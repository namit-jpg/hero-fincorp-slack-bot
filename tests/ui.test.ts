import { describe, expect, test } from "vitest";
import { approvalBlocks, decisionModal, pendingListBlocks } from "../convex/approvals/ui";
import { summarise } from "../convex/collections/model";
import { A, dayBlocks, escalationBlocks, outcomeModal, readOutcomeForm, validateOutcomeForm } from "../convex/collections/ui";
import { loadConfig } from "../convex/lib/config";

const cfg = loadConfig({}).config;

const visit = (over: Record<string, unknown> = {}): any => ({
  _id: "v1",
  _creationTime: 0,
  dayKey: "2026-11-14",
  agentSlackId: "U_AGENT",
  source: "upload",
  externalKey: "HFCL/TW/1",
  loanNumber: "HFCL/TW/1",
  customerName: "Ramesh <Kumar>",
  product: "Two-Wheeler Loan",
  bucket: "Bucket 2",
  dpd: 42,
  overdueAmount: 4500,
  address: "Kothrud, Pune",
  status: "pending",
  ...over,
});

const approval = (over: Record<string, unknown> = {}): any => ({
  _id: "a1",
  _creationTime: 0,
  workitemId: "04i000000000001",
  processInstanceId: "04g000000000001",
  processName: "Credit Deviation",
  targetId: "006000000000001",
  targetType: "Opportunity",
  targetName: "Kavya Enterprises",
  actorSfId: "005A",
  actorName: "Credit Manager",
  actorType: "User",
  submitterName: "Branch Credit Officer",
  sfCreatedAt: Date.UTC(2026, 10, 14, 4, 0),
  status: "notified",
  approverSlackIds: ["U_APPROVER"],
  messages: [],
  updatedAt: 0,
  ...over,
});

const detail = {
  recordUrl: "https://hfc.my.salesforce.com/lightning/r/006000000000001/view",
  fields: [
    { label: "Amount", value: "₹62,00,000" },
    { label: "Deviation", value: "LTV 78% vs 75% cap" },
  ],
  justification: "Prime location; clean 5-year LAP record.",
  history: [
    { status: "Started", actor: "Officer", comments: "Prime location", at: "2026-11-13T05:00:00.000+0000" },
    { status: "Approved", actor: "Credit Manager", comments: "OK at L1", at: "2026-11-13T06:00:00.000+0000" },
  ],
  documents: [{ title: "valuation.pdf", url: "https://x/doc" }],
  stepLabel: "Level 2",
};

describe("collections UI", () => {
  test("escapes customer text in mrkdwn", () => {
    const blocks = dayBlocks({ cfg, dayKey: "2026-11-14", visits: [visit()], summary: summarise("U_AGENT", [visit()]), started: true });
    expect(JSON.stringify(blocks)).toContain("Ramesh &lt;Kumar&gt;");
  });
  test("day card stays under Slack's 50-block limit for large allocations", () => {
    const many = Array.from({ length: 60 }, (_, i) => visit({ _id: `v${i}`, loanNumber: `L${i}` }));
    const blocks = dayBlocks({ cfg, dayKey: "2026-11-14", visits: many, summary: summarise("U_AGENT", many), started: false });
    expect(blocks.length).toBeLessThanOrEqual(50);
    expect(JSON.stringify(blocks)).toContain("Showing 20 of 60");
  });
  test("logged visits show the outcome, pending ones a button", () => {
    const logged = visit({ _id: "v2", status: "logged", outcome: "PTP", outcomeDetails: { amount: 4500, ptpDate: "2026-11-20" } });
    const blocks = dayBlocks({ cfg, dayKey: "2026-11-14", visits: [visit(), logged], summary: summarise("U_AGENT", [visit(), logged]), started: true });
    const text = JSON.stringify(blocks);
    expect(text).toContain("Promised to pay — ₹4,500 by 20 Nov 2026");
    expect(blocks.filter((b: any) => b.accessory?.action_id === A.logOpen)).toHaveLength(1);
  });
  test("outcome modal shows outcome-specific fields and submit only once chosen", () => {
    const blank = outcomeModal(cfg, visit(), undefined, "2026-11-14");
    expect(blank.submit).toBeUndefined();
    const ptp = outcomeModal(cfg, visit(), "PTP", "2026-11-14");
    const ids = ptp.blocks.map((b: any) => b.block_id).filter(Boolean);
    expect(ids).toEqual(["outcome", "amount", "ptp_date", "mode", "remarks", "file"]);
    const refused = outcomeModal(cfg, visit(), "REFUSED", "2026-11-14");
    expect(refused.blocks.find((b: any) => b.block_id === "remarks").optional).toBe(false);
    expect(ptp.title.text.length).toBeLessThanOrEqual(24);
    expect(ptp.submit.text.length).toBeLessThanOrEqual(24);
  });
  test("form reading and validation", () => {
    const values = {
      outcome: { [A.outcomePick]: { selected_option: { value: "PTP" } } },
      amount: { v: { value: "4500" } },
      ptp_date: { v: { selected_date: "2026-11-10" } },
    };
    const form = readOutcomeForm(values);
    expect(form).toMatchObject({ outcome: "PTP", amount: 4500, ptpDate: "2026-11-10" });
    expect(validateOutcomeForm(form, "2026-11-14")).toEqual({ ptp_date: "The promised date cannot be in the past." });
    expect(validateOutcomeForm({ ...form, ptpDate: "2027-01-30" }, "2026-11-14").ptp_date).toMatch(/30 days/);
    expect(validateOutcomeForm({ ...form, ptpDate: "2026-11-20" }, "2026-11-14")).toEqual({});
    expect(validateOutcomeForm({ outcome: "REFUSED", reason: "Other", remarks: "no" }, "2026-11-14")).toHaveProperty("remarks");
    expect(validateOutcomeForm({ outcome: "PAID", amount: 0 }, "2026-11-14")).toMatchObject({ amount: expect.any(String), mode: expect.any(String) });
    expect(validateOutcomeForm({}, "2026-11-14")).toEqual({ outcome: "Choose an outcome." });
  });
  test("escalation card offers ownership until someone takes it", () => {
    const v = visit({ status: "logged", outcome: "REFUSED", outcomeDetails: { reason: "Disputes the dues", remarks: "Says he paid" }, loggedAt: Date.UTC(2026, 10, 14, 6, 0) });
    expect(JSON.stringify(escalationBlocks({ visit: v, agentSlackId: "U_AGENT", offsetMinutes: 330 }))).toContain(A.escalationOwn);
    const owned = JSON.stringify(escalationBlocks({ visit: v, agentSlackId: "U_AGENT", ownerSlackId: "U_LEGAL", offsetMinutes: 330 }));
    expect(owned).not.toContain(A.escalationOwn);
    expect(owned).toContain("<@U_LEGAL>");
    expect(owned).toContain("14 Nov 2026, 11:30");
  });
});

describe("approvals UI", () => {
  test("card shows fields, justification, history and documents with actions", () => {
    const blocks = approvalBlocks({ title: "Credit deviation approval", approval: approval(), detail, offsetMinutes: 330 });
    const text = JSON.stringify(blocks);
    expect(text).toContain("LTV 78% vs 75% cap");
    expect(text).toContain("Prime location; clean 5-year LAP record.");
    expect(text).toContain("Approved by Credit Manager on 13 Nov 2026");
    expect(text).toContain("valuation.pdf");
    expect(text).toContain("waiting since 14 Nov 2026, 09:30");
    const actions = blocks.find((b: any) => b.type === "actions");
    expect(actions.elements.map((e: any) => e.text.text)).toEqual(["Approve", "Reject", "Open in Salesforce"]);
  });
  test("decided card has no buttons", () => {
    const blocks = approvalBlocks({ title: "t", approval: approval(), detail, offsetMinutes: 330, state: { kind: "decided", text: "✅ Approved" } });
    expect(blocks.find((b: any) => b.type === "actions")).toBeUndefined();
  });
  test("reject requires a comment, approve does not", () => {
    expect(decisionModal({ approval: approval(), action: "Reject", title: "t" }).blocks[1].optional).toBe(false);
    expect(decisionModal({ approval: approval(), action: "Approve", title: "t" }).blocks[1].optional).toBe(true);
  });
  test("pending list handles empty", () => {
    expect(JSON.stringify(pendingListBlocks([], "Credit deviation approval", 330))).toContain("Nothing is waiting");
  });
});
