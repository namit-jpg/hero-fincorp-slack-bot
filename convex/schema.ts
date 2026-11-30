import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// Salesforce stays the system of record. These tables hold only what Slack
// needs to route work and keep its messages in step: who is who, the day's
// allocation slice, approval routing state, scheduled reminders and an audit
// trail of every action (including every refusal).

export const outcomeValidator = v.union(
  v.literal("PAID"),
  v.literal("PTP"),
  v.literal("REFUSED"),
  v.literal("NOT_AVAILABLE"),
);

export default defineSchema({
  // Slack user <-> Salesforce user. Resolved automatically by email /
  // username / federation ID, or linked manually by an admin.
  identities: defineTable({
    slackUserId: v.string(),
    slackName: v.optional(v.string()),
    email: v.optional(v.string()),
    sfUserId: v.optional(v.string()),
    sfUsername: v.optional(v.string()),
    sfName: v.optional(v.string()),
    sfManagerId: v.optional(v.string()),
    managerSlackId: v.optional(v.string()),
    linkedBy: v.union(v.literal("auto"), v.literal("manual")),
    resolvedAt: v.number(),
  })
    .index("by_slack", ["slackUserId"])
    .index("by_sf_user", ["sfUserId"])
    .index("by_email", ["email"]),

  // One row per assigned visit per local day.
  visits: defineTable({
    dayKey: v.string(),
    agentSlackId: v.string(),
    agentSfUserId: v.optional(v.string()),
    source: v.union(v.literal("salesforce"), v.literal("upload")),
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
    status: v.union(v.literal("pending"), v.literal("saving"), v.literal("logged"), v.literal("failed")),
    outcome: v.optional(outcomeValidator),
    outcomeDetails: v.optional(v.any()),
    loggedAt: v.optional(v.number()),
    sfResults: v.optional(v.array(v.any())),
    lastError: v.optional(v.string()),
  })
    .index("by_agent_day", ["agentSlackId", "dayKey"])
    .index("by_day", ["dayKey"])
    .index("by_day_key", ["dayKey", "externalKey"])
    .index("by_external", ["externalKey"]),

  // Per agent per day: when they started, and where their day card lives.
  agentDays: defineTable({
    agentSlackId: v.string(),
    dayKey: v.string(),
    startedAt: v.optional(v.number()),
    cardChannel: v.optional(v.string()),
    cardTs: v.optional(v.string()),
    nudges: v.array(v.string()),
  }).index("by_agent_day", ["agentSlackId", "dayKey"]),

  // Refusal escalations posted to the collections/legal ops channel.
  escalations: defineTable({
    visitId: v.id("visits"),
    channel: v.string(),
    ts: v.string(),
    ownerSlackId: v.optional(v.string()),
    status: v.union(v.literal("open"), v.literal("owned"), v.literal("closed")),
    caseId: v.optional(v.string()),
  }).index("by_visit", ["visitId"]),

  // One row per Salesforce ProcessInstanceWorkitem routed to Slack.
  approvals: defineTable({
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
    status: v.union(
      v.literal("new"),
      v.literal("notified"),
      v.literal("unrouted"),
      v.literal("deciding"),
      v.literal("approved"),
      v.literal("rejected"),
      v.literal("closed_elsewhere"),
      v.literal("error"),
    ),
    approverSlackIds: v.array(v.string()),
    messages: v.array(v.object({ channel: v.string(), ts: v.string(), slackUserId: v.optional(v.string()) })),
    detail: v.optional(v.any()),
    decision: v.optional(v.any()),
    lastError: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_workitem", ["workitemId"])
    .index("by_status", ["status"])
    .index("by_instance", ["processInstanceId"]),

  // Reminders scheduled for a future date (promise-to-pay, revisit).
  reminders: defineTable({
    kind: v.union(v.literal("ptp_eve"), v.literal("ptp_due"), v.literal("revisit")),
    visitId: v.id("visits"),
    slackUserId: v.string(),
    runAt: v.number(),
    status: v.union(v.literal("scheduled"), v.literal("sent"), v.literal("cancelled"), v.literal("failed")),
  }).index("by_visit", ["visitId"]),

  // Checkpoints already run today (day start, nudges) — makes crons idempotent.
  checkpoints: defineTable({
    dayKey: v.string(),
    name: v.string(),
    ranAt: v.number(),
    summary: v.optional(v.any()),
  }).index("by_day_name", ["dayKey", "name"]),

  // Slack retries events it thinks were not acknowledged; drop duplicates.
  slackEvents: defineTable({ eventId: v.string(), receivedAt: v.number() }).index("by_event", ["eventId"]),

  sfTokens: defineTable({
    username: v.string(),
    accessToken: v.string(),
    instanceUrl: v.string(),
    issuedAt: v.number(),
  }).index("by_username", ["username"]),

  // Demo mode only: every message posted, so a demo reset can remove them.
  postedMessages: defineTable({ channel: v.string(), ts: v.string(), at: v.number() }),

  kv: defineTable({ key: v.string(), value: v.any(), updatedAt: v.number() }).index("by_key", ["key"]),

  // Production support: issues partners post in the support channels, and the
  // knowledge base of fixes that grows from every resolved ticket.
  supportTickets: defineTable({
    number: v.number(),
    channel: v.string(),
    ts: v.string(),
    reporterSlackId: v.string(),
    lob: v.string(),
    text: v.string(),
    fileIds: v.array(v.string()),
    status: v.union(v.literal("suggested"), v.literal("open"), v.literal("owned"), v.literal("resolved")),
    resolvedBy: v.optional(v.union(v.literal("knowledge_base"), v.literal("team"))),
    kbId: v.optional(v.id("kbArticles")),
    ownerSlackId: v.optional(v.string()),
    teamChannel: v.optional(v.string()),
    teamTs: v.optional(v.string()),
    caseId: v.optional(v.string()),
    caseUrl: v.optional(v.string()),
    rootCause: v.optional(v.string()),
    resolution: v.optional(v.string()),
    createdAt: v.number(),
    resolvedAt: v.optional(v.number()),
  })
    .index("by_message", ["channel", "ts"])
    .index("by_status", ["status"]),

  kbArticles: defineTable({
    title: v.string(),
    symptoms: v.string(),
    fix: v.string(),
    lob: v.optional(v.string()),
    keywords: v.array(v.string()),
    timesUsed: v.number(),
    source: v.union(v.literal("seed"), v.literal("ticket")),
    ticketNumber: v.optional(v.number()),
    updatedAt: v.number(),
  }),

  audit: defineTable({
    at: v.number(),
    actorSlackId: v.optional(v.string()),
    action: v.string(),
    target: v.optional(v.string()),
    ok: v.boolean(),
    detail: v.optional(v.any()),
  }).index("by_at", ["at"]),
});
