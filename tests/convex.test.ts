import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { internal } from "../convex/_generated/api";
import schema from "../convex/schema";
import { A as APR } from "../convex/approvals/ui";
import { A as COL } from "../convex/collections/ui";
import { computeSlackSignature } from "../convex/lib/slackVerify";

const modules = import.meta.glob("../convex/**/*.ts");
const SECRET = "test-signing-secret";
const saved = { ...process.env };

beforeEach(() => {
  process.env.SLACK_SIGNING_SECRET = SECRET;
  process.env.SLACK_BOT_TOKEN = "xoxb-test";
  process.env.SLACK_ALLOWED_TEAM_IDS = "T_HFC";
});
afterEach(() => {
  process.env = { ...saved };
});

async function signed(body: string, contentType: string) {
  const ts = String(Math.floor(Date.now() / 1000));
  return {
    method: "POST",
    body,
    headers: {
      "Content-Type": contentType,
      "X-Slack-Request-Timestamp": ts,
      "X-Slack-Signature": await computeSlackSignature(SECRET, ts, body),
    },
  };
}
const interaction = async (payload: unknown) =>
  signed(`payload=${encodeURIComponent(JSON.stringify(payload))}`, "application/x-www-form-urlencoded");

const row = (over: Record<string, unknown> = {}) => ({
  agentSlackId: "U_AGENT",
  externalKey: "HFCL/TW/1",
  loanNumber: "HFCL/TW/1",
  customerName: "Ramesh Kumar",
  overdueAmount: 4500,
  ...over,
});

describe("Slack endpoints", () => {
  test("URL verification is answered even before the signing secret is set", async () => {
    delete process.env.SLACK_SIGNING_SECRET;
    const t = convexTest(schema, modules);
    const res = await t.fetch("/slack/events", { method: "POST", body: JSON.stringify({ type: "url_verification", challenge: "abc" }) });
    expect(await res.json()).toEqual({ challenge: "abc" });
  });

  test("unsigned or tampered requests are rejected and audited", async () => {
    const t = convexTest(schema, modules);
    const res = await t.fetch("/slack/events", { method: "POST", body: JSON.stringify({ type: "event_callback" }), headers: { "X-Slack-Request-Timestamp": "1", "X-Slack-Signature": "v0=bad" } });
    expect(res.status).toBe(401);
    const good = await signed(JSON.stringify({ type: "event_callback" }), "application/json");
    const tampered = await t.fetch("/slack/interactivity", { ...good, body: good.body + "x" });
    expect(tampered.status).toBe(401);
    const audit = await t.query(internal.core.store.recentAudit, {});
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["slack.events.rejected", "slack.interactivity.rejected"]));
  });

  test("events from another workspace are ignored; duplicates are dropped", async () => {
    const t = convexTest(schema, modules);
    const foreign = { type: "event_callback", team_id: "T_OTHER", event_id: "Ev0", event: { type: "app_home_opened", user: "U1", tab: "home" } };
    expect((await t.fetch("/slack/events", await signed(JSON.stringify(foreign), "application/json"))).status).toBe(200);
    expect(await t.mutation(internal.core.store.claimSlackEvent, { eventId: "Ev0" })).toBe(true);

    const ours = { ...foreign, team_id: "T_HFC", event_id: "Ev1", event: { type: "message", channel_type: "channel" } };
    await t.fetch("/slack/events", await signed(JSON.stringify(ours), "application/json"));
    expect(await t.mutation(internal.core.store.claimSlackEvent, { eventId: "Ev1" })).toBe(false);
  });

  test("slash command help answers inline", async () => {
    const t = convexTest(schema, modules);
    const res = await t.fetch("/slack/commands", await signed("team_id=T_HFC&user_id=U1&text=help&response_url=https%3A%2F%2Fx", "application/x-www-form-urlencoded"));
    const body = await res.json();
    expect(body.response_type).toBe("ephemeral");
    expect(body.text).toContain("visits");
  });

  test("health endpoint exposes no secrets", async () => {
    const t = convexTest(schema, modules);
    const body = await (await t.fetch("/health", { method: "GET" })).json();
    expect(body.ok).toBe(true);
    expect(JSON.stringify(body)).not.toContain("xoxb");
  });
});

describe("collections", () => {
  test("allocation upsert never touches logged visits; prune removes de-allocated pending ones", async () => {
    const t = convexTest(schema, modules);
    const day = "2026-11-14";
    await t.mutation(internal.collections.model.upsertAllocation, { dayKey: day, source: "upload", rows: [row(), row({ externalKey: "L2", loanNumber: "L2" })] });
    const { visits } = await t.query(internal.collections.model.forAgentDay, { agentSlackId: "U_AGENT", dayKey: day });
    expect(visits).toHaveLength(2);
    const first = visits.find((v) => v.externalKey === "HFCL/TW/1")!;
    await t.mutation(internal.collections.model.beginSave, { visitId: first._id, slackUserId: "U_AGENT", outcome: "PAID", details: { amount: 4500 } });
    await t.mutation(internal.collections.model.finishSave, { visitId: first._id, ok: true, sfResults: [] });

    // Re-upload moves the logged visit to someone else and drops L2: neither may affect the logged one.
    const res = await t.mutation(internal.collections.model.upsertAllocation, { dayKey: day, source: "upload", rows: [row({ agentSlackId: "U_OTHER" })] });
    expect(res).toEqual({ inserted: 0, updated: 0, reassigned: 0 });
    expect(await t.mutation(internal.collections.model.pruneAllocation, { dayKey: day, source: "upload", keepKeys: ["HFCL/TW/1"] })).toEqual({ removed: 1 });
    const after = await t.query(internal.collections.model.forAgentDay, { agentSlackId: "U_AGENT", dayKey: day });
    expect(after.visits.map((v) => [v.externalKey, v.status])).toEqual([["HFCL/TW/1", "logged"]]);
  });

  test("an agent cannot log another agent's visit, or log one twice", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.collections.model.upsertAllocation, { dayKey: "2026-11-14", source: "upload", rows: [row()] });
    const { visits } = await t.query(internal.collections.model.forAgentDay, { agentSlackId: "U_AGENT", dayKey: "2026-11-14" });
    const id = visits[0]._id;
    expect(await t.mutation(internal.collections.model.beginSave, { visitId: id, slackUserId: "U_INTRUDER", outcome: "PAID", details: {} })).toMatch(/someone else/);
    expect(await t.mutation(internal.collections.model.beginSave, { visitId: id, slackUserId: "U_AGENT", outcome: "PAID", details: {} })).toBeNull();
    expect(await t.mutation(internal.collections.model.beginSave, { visitId: id, slackUserId: "U_AGENT", outcome: "PAID", details: {} })).toMatch(/already being saved/);
    const audit = await t.query(internal.core.store.recentAudit, {});
    expect(audit.find((a) => a.action === "collections.outcome.denied")?.actorSlackId).toBe("U_INTRUDER");
  });

  test("modal submission: validation errors come back inline, a valid one is claimed and queued", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.collections.model.upsertAllocation, { dayKey: "2026-11-14", source: "upload", rows: [row()] });
    const { visits } = await t.query(internal.collections.model.forAgentDay, { agentSlackId: "U_AGENT", dayKey: "2026-11-14" });
    const view = (values: unknown) => ({
      type: "view_submission",
      team: { id: "T_HFC" },
      user: { id: "U_AGENT" },
      view: { id: "V1", callback_id: COL.logSubmit, private_metadata: JSON.stringify({ visitId: visits[0]._id }), state: { values } },
    });
    const bad = await t.fetch("/slack/interactivity", await interaction(view({ outcome: { [COL.outcomePick]: { selected_option: { value: "REFUSED" } } } })));
    expect(await bad.json()).toEqual({ response_action: "errors", errors: { reason: "Choose a reason.", remarks: "Describe what the customer said." } });

    const good = await t.fetch(
      "/slack/interactivity",
      await interaction(
        view({
          outcome: { [COL.outcomePick]: { selected_option: { value: "REFUSED" } } },
          reason: { v: { selected_option: { value: "Disputes the dues" } } },
          remarks: { v: { value: "Says the EMI was already paid in cash" } },
        }),
      ),
    );
    expect((await good.json()).response_action).toBe("update");
    const v = await t.query(internal.collections.model.get, { visitId: visits[0]._id });
    expect(v).toMatchObject({ status: "saving", outcome: "REFUSED", outcomeDetails: { reason: "Disputes the dues" } });
  });

  test("checkpoints and nudges fire once per day", async () => {
    const t = convexTest(schema, modules);
    expect(await t.mutation(internal.collections.model.claimCheckpoint, { dayKey: "2026-11-14", name: "nudge_18:00" })).toBe(true);
    expect(await t.mutation(internal.collections.model.claimCheckpoint, { dayKey: "2026-11-14", name: "nudge_18:00" })).toBe(false);
    expect(await t.mutation(internal.collections.model.recordNudge, { agentSlackId: "U", dayKey: "2026-11-14", nudge: "n" })).toBe(true);
    expect(await t.mutation(internal.collections.model.recordNudge, { agentSlackId: "U", dayKey: "2026-11-14", nudge: "n" })).toBe(false);
  });
});

describe("approvals", () => {
  const item = {
    workitemId: "04i000000000001AAA",
    processInstanceId: "04g000000000001AAA",
    processName: "Credit Deviation",
    targetId: "006000000000001AAA",
    targetType: "Opportunity",
    targetName: "Kavya Enterprises",
    actorSfId: "005000000000001AAA",
    actorName: "Credit Manager",
    actorType: "User",
  };

  test("work items are inserted once and re-offered only while unrouted", async () => {
    const t = convexTest(schema, modules);
    const [id] = await t.mutation(internal.approvals.model.upsertWorkitems, { items: [item] });
    expect(await t.mutation(internal.approvals.model.upsertWorkitems, { items: [item] })).toEqual([id]); // still "new"
    await t.mutation(internal.approvals.model.setRouted, { approvalId: id, approverSlackIds: ["U_APPROVER"], messages: [], detail: {} });
    expect(await t.mutation(internal.approvals.model.upsertWorkitems, { items: [item] })).toEqual([]);
    expect(await t.mutation(internal.approvals.model.setUnrouted, { approvalId: id, reason: "x" })).toBe(true);
    expect(await t.mutation(internal.approvals.model.setUnrouted, { approvalId: id, reason: "x" })).toBe(false);
  });

  test("only the routed approver can decide, and only once", async () => {
    const t = convexTest(schema, modules);
    const [id] = await t.mutation(internal.approvals.model.upsertWorkitems, { items: [item] });
    await t.mutation(internal.approvals.model.setRouted, { approvalId: id, approverSlackIds: ["U_APPROVER"], messages: [], detail: {} });
    expect(await t.mutation(internal.approvals.model.beginDecision, { approvalId: id, slackUserId: "U_RM" })).toMatch(/not the approver/);
    expect(await t.mutation(internal.approvals.model.beginDecision, { approvalId: id, slackUserId: "U_APPROVER" })).toBeNull();
    expect(await t.mutation(internal.approvals.model.beginDecision, { approvalId: id, slackUserId: "U_APPROVER" })).toMatch(/already being recorded/);
    const pending = await t.query(internal.approvals.model.pendingFor, { slackUserId: "U_APPROVER" });
    expect(pending).toHaveLength(0);
  });

  test("a rejection without a reason is refused in the modal", async () => {
    const t = convexTest(schema, modules);
    const [id] = await t.mutation(internal.approvals.model.upsertWorkitems, { items: [item] });
    const res = await t.fetch(
      "/slack/interactivity",
      await interaction({
        type: "view_submission",
        team: { id: "T_HFC" },
        user: { id: "U_APPROVER" },
        view: { id: "V2", callback_id: APR.decideSubmit, private_metadata: JSON.stringify({ approvalId: id, action: "Reject" }), state: { values: { comment: { v: { value: "" } } } } },
      }),
    );
    expect(await res.json()).toEqual({ response_action: "errors", errors: { comment: "Give a reason for the rejection." } });
  });
});

describe("identity", () => {
  test("automatic resolution never overwrites a manual link or erases known values", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.core.identity.upsert, { slackUserId: "U1", sfUserId: "005X", sfUsername: "a@hfc.com", linkedBy: "manual" });
    await t.mutation(internal.core.identity.upsert, { slackUserId: "U1", sfUserId: "005Y", email: "alias@hfc.com", linkedBy: "auto" });
    const row = await t.query(internal.core.identity.bySlack, { slackUserId: "U1" });
    expect(row).toMatchObject({ sfUserId: "005X", sfUsername: "a@hfc.com", email: "alias@hfc.com", linkedBy: "manual" });
    await t.mutation(internal.core.identity.upsert, { slackUserId: "U2", sfUserId: "005Z", linkedBy: "auto" });
    await t.mutation(internal.core.identity.upsert, { slackUserId: "U2", email: "x@hfc.com", linkedBy: "auto" });
    expect(await t.query(internal.core.identity.bySlack, { slackUserId: "U2" })).toMatchObject({ sfUserId: "005Z", email: "x@hfc.com" });
  });
});
