// End-to-end flows with Slack and Salesforce stubbed at the HTTP layer.
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import schema from "../convex/schema";
import { A as COL } from "../convex/collections/ui";
import { bytesToBase64 } from "../convex/lib/salesforce";
import { computeSlackSignature } from "../convex/lib/slackVerify";

const modules = import.meta.glob("../convex/**/*.ts");
const SECRET = "s";
const saved = { ...process.env };
const realFetch = globalThis.fetch;

type Call = { url: string; method: string; body: any; headers: Record<string, string> };
let calls: Call[] = [];
let sfHandler: (path: string, method: string, body: any) => any = () => ({});
let tokenSubjects: string[] = [];

function decodeJwtSub(assertion: string) {
  const p = assertion.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(p + "==".slice(0, (4 - (p.length % 4)) % 4))).sub;
}

function installFetch() {
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    let body: any = init.body;
    const ct = String(init.headers?.["Content-Type"] ?? "");
    if (typeof body === "string" && ct.includes("json")) body = JSON.parse(body);
    else if (typeof body === "string") body = Object.fromEntries(new URLSearchParams(body));
    calls.push({ url, method, body, headers: init.headers ?? {} });
    const ok = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

    if (url.startsWith("https://slack.com/api/")) {
      const m = url.slice("https://slack.com/api/".length);
      if (m === "users.info") return ok({ ok: true, user: { id: body.user, real_name: "Agent", profile: { email: `${body.user.toLowerCase()}@hfc.test`, real_name: "Agent" } } });
      if (m === "users.lookupByEmail") return ok({ ok: true, user: { id: `U_${body.email.split("@")[0].toUpperCase()}`, profile: { real_name: "Person" } } });
      if (m === "chat.postMessage") return ok({ ok: true, channel: body.channel.startsWith("C") ? body.channel : `D_${body.channel}`, ts: String(calls.length) });
      return ok({ ok: true });
    }
    if (url.endsWith("/services/oauth2/token")) {
      tokenSubjects.push(decodeJwtSub(body.assertion));
      return ok({ access_token: "tok", instance_url: "https://hfc.my.salesforce.com" });
    }
    if (url.startsWith("https://hfc.my.salesforce.com/services/data/")) {
      const path = decodeURIComponent(url.replace(/^https:\/\/hfc\.my\.salesforce\.com\/services\/data\/v\d+\.\d+/, ""));
      return ok(sfHandler(path, method, body));
    }
    return new Response("not mocked", { status: 500 });
  }) as typeof fetch;
}

async function testKeyPem() {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  return `-----BEGIN PRIVATE KEY-----\n${bytesToBase64(der)}\n-----END PRIVATE KEY-----`;
}

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  tokenSubjects = [];
  process.env.SLACK_SIGNING_SECRET = SECRET;
  process.env.SLACK_BOT_TOKEN = "xoxb-test";
  process.env.HFC_ESCALATION_CHANNEL_ID = "C_ESC";
  process.env.HFC_DEFAULT_MANAGER_SLACK_IDS = "U_MGR";
  installFetch();
});
afterEach(() => {
  vi.useRealTimers();
  globalThis.fetch = realFetch;
  process.env = { ...saved };
});

const slackCalls = (method: string) => calls.filter((c) => c.url === `https://slack.com/api/${method}`);

describe("field collections, end to end (SF_MODE=simulate)", () => {
  test("a refusal is recorded, escalated to ops and the manager, and the modal confirms", async () => {
    const t = convexTest(schema, modules);
    const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    await t.mutation(internal.collections.model.upsertAllocation, {
      dayKey: day,
      source: "upload",
      rows: [{ agentSlackId: "U_AGENT", externalKey: "006000000000001AAA", recordId: "006000000000001AAA", loanNumber: "HFCL/TW/1", customerName: "Ramesh Kumar", overdueAmount: 4500 }],
    });
    const { visits } = await t.query(internal.collections.model.forAgentDay, { agentSlackId: "U_AGENT", dayKey: day });
    const payload = {
      type: "view_submission",
      user: { id: "U_AGENT" },
      view: {
        id: "V1",
        callback_id: COL.logSubmit,
        private_metadata: JSON.stringify({ visitId: visits[0]._id }),
        state: {
          values: {
            outcome: { [COL.outcomePick]: { selected_option: { value: "REFUSED" } } },
            reason: { v: { selected_option: { value: "Disputes the dues" } } },
            remarks: { v: { value: "Says the EMI was paid in cash" } },
          },
        },
      },
    };
    const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
    const ts = String(Math.floor(Date.now() / 1000));
    const res = await t.fetch("/slack/interactivity", {
      method: "POST",
      body,
      headers: { "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": await computeSlackSignature(SECRET, ts, body) },
    });
    expect((await res.json()).response_action).toBe("update");
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const visit = await t.query(internal.collections.model.get, { visitId: visits[0]._id });
    expect(visit?.status).toBe("logged");
    expect(visit?.sfResults?.map((r: any) => [r.object, r.simulated])).toEqual([
      ["Task", true],
      ["Case", true],
    ]);
    expect(visit?.sfResults?.[0].body).toMatchObject({ WhatId: "006000000000001AAA", Status: "Completed", Subject: "Collection visit: customer refused to pay — HFCL/TW/1" });
    expect(visit?.sfResults?.[0].body.Description).toContain("Refusal reason: Disputes the dues");

    const posts = slackCalls("chat.postMessage").map((c) => c.body.channel);
    expect(posts).toEqual(expect.arrayContaining(["C_ESC", "U_MGR"]));
    expect(JSON.stringify(slackCalls("views.update").map((c) => c.body.view))).toContain("Outcome saved");
    expect(await t.query(internal.core.store.recentAudit, {})).toEqual(expect.arrayContaining([expect.objectContaining({ action: "collections.outcome.refused", ok: true })]));
    // No Salesforce traffic at all in simulate mode with no credentials.
    expect(calls.some((c) => c.url.includes("salesforce.com"))).toBe(false);
  });
});

describe("credit deviation approval, end to end (SF_MODE=live, stubbed org)", () => {
  test("poll routes to the approver by DM, the decision is made as the approver, the card updates", async () => {
    process.env.SF_MODE = "live";
    process.env.SF_LOGIN_URL = "https://hfc.my.salesforce.com";
    process.env.SF_CONSUMER_KEY = "CK";
    process.env.SF_INTEGRATION_USERNAME = "integration@hfc.test";
    process.env.SF_PRIVATE_KEY = await testKeyPem();
    process.env.HFC_APPROVAL_PROCESS_NAMES = "Credit_Deviation";
    process.env.HFC_APPROVAL_DISPLAY_FIELDS = JSON.stringify({ Opportunity: ["Amount"] });
    process.env.HFC_APPROVALS_LOG_CHANNEL_ID = "C_LOG";

    let workitemAlive = true;
    let currentActor = "005000000000APPAAA";
    const approvalCalls: any[] = [];
    sfHandler = (path, method, body) => {
      if (path.startsWith("/process/approvals/")) {
        approvalCalls.push(body);
        workitemAlive = false;
        return [{ success: true, instanceStatus: "Pending", newWorkitemIds: ["04i000000000002AAA"] }];
      }
      if (path.includes("FROM ProcessInstanceWorkitem WHERE ProcessInstance.Status")) {
        expect(path).toContain("DeveloperName IN ('Credit_Deviation')");
        expect(path).toMatch(/AND CreatedDate >= \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z ORDER BY/);
        return {
          done: true,
          records: workitemAlive
            ? [
                {
                  Id: "04i000000000001AAA",
                  CreatedDate: "2026-11-14T04:00:00.000+0000",
                  ActorId: "005000000000APPAAA",
                  Actor: { Name: "Credit Manager", Type: "User" },
                  ProcessInstanceId: "04g000000000001AAA",
                  ProcessInstance: {
                    TargetObjectId: "006000000000001AAA",
                    TargetObject: { Name: "Kavya Enterprises", Type: "Opportunity" },
                    ProcessDefinition: { DeveloperName: "Credit_Deviation", Name: "Credit Deviation" },
                    SubmittedById: "005000000000SUBAAA",
                    SubmittedBy: { Name: "Branch Officer" },
                  },
                },
              ]
            : [],
        };
      }
      if (path.includes("FROM ProcessInstanceWorkitem WHERE Id IN"))
        return { done: true, records: workitemAlive ? [{ Id: "04i000000000001AAA", ActorId: currentActor, Actor: { Name: "Credit Head", Type: "User" } }] : [] };
      if (path.includes("FROM User WHERE Id = '005000000000HEDAAA'")) return { done: true, records: [{ Id: "005000000000HEDAAA", Username: "head@hfc.test", Email: "head@hfc.test", Name: "Credit Head", IsActive: true }] };
      if (path.includes("FROM User WHERE Id = '005000000000APPAAA'")) return { done: true, records: [{ Id: "005000000000APPAAA", Username: "approver@hfc.test", Email: "approver@hfc.test", Name: "Credit Manager", IsActive: true }] };
      if (path.includes("FROM User WHERE IsActive = true")) return { done: true, records: [{ Id: "005000000000APPAAA", Username: "approver@hfc.test", Email: "u_approver@hfc.test", Name: "Credit Manager", IsActive: true }] };
      if (path.includes("FROM User")) return { done: true, records: [] };
      if (path.startsWith("/sobjects/Opportunity/describe")) return { fields: [{ name: "Amount", label: "Loan amount", type: "currency" }] };
      if (path.includes("FROM Opportunity")) return { done: true, records: [{ Id: "006000000000001AAA", Amount: 6200000 }] };
      if (path.includes("FROM ProcessInstanceStep")) return { done: true, records: [{ StepStatus: "Started", Comments: "LTV 78% on a prime property", Actor: { Name: "Branch Officer" }, CreatedDate: "2026-11-14T04:00:00.000+0000" }] };
      if (path.includes("FROM ContentDocumentLink")) return { done: true, records: [] };
      return { done: true, records: [] };
    };

    const t = convexTest(schema, modules);
    const pollResult = await t.action(internal.approvals.actions.poll, { reason: "test" });
    expect(pollResult).toMatchObject({ pending: 1, routed: 1, closed: 0 });

    const dm = slackCalls("chat.postMessage").find((c) => c.body.channel === "U_APPROVER")!;
    const card = JSON.stringify(dm.body.blocks);
    expect(card).toContain("Kavya Enterprises");
    expect(card).toContain("₹62,00,000");
    expect(card).toContain("LTV 78% on a prime property");
    expect(card).toContain("apr_approve_open");

    // Reassigned in Salesforce: the old card is retired and the new approver gets it.
    currentActor = "005000000000HEDAAA";
    await t.action(internal.approvals.actions.poll, { reason: "test" });
    expect(slackCalls("chat.update").map((c) => JSON.stringify(c.body.blocks)).join()).toContain("Reassigned");
    expect(await t.query(internal.approvals.model.pendingFor, { slackUserId: "U_APPROVER" })).toHaveLength(0);
    const headCard = slackCalls("chat.postMessage").find((c) => c.body.channel === "U_HEAD");
    expect(headCard).toBeDefined();

    // Back to the original approver for the decision part of the flow.
    currentActor = "005000000000APPAAA";
    await t.action(internal.approvals.actions.poll, { reason: "test" });
    const [row] = await t.query(internal.approvals.model.pendingFor, { slackUserId: "U_APPROVER" });
    expect(await t.mutation(internal.approvals.model.beginDecision, { approvalId: row._id, slackUserId: "U_APPROVER" })).toBeNull();
    tokenSubjects = [];
    await t.action(internal.approvals.actions.decide, { approvalId: row._id, slackUserId: "U_APPROVER", action: "Approve", comment: "OK within policy", viewId: "V9" });

    expect(approvalCalls).toEqual([{ requests: [{ actionType: "Approve", contextId: "04i000000000001AAA", comments: "OK within policy" }] }]);
    expect(tokenSubjects).toContain("approver@hfc.test"); // decided as the approver, not the integration user
    const updated = slackCalls("chat.update").map((c) => JSON.stringify(c.body.blocks)).join();
    expect(updated).toContain("Approved");
    expect(updated).toContain("Moved to the next approver");
    expect((await t.query(internal.approvals.model.get, { approvalId: row._id }))?.status).toBe("approved");
  });
});
