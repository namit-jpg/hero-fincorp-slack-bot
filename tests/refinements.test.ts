// Approver ↔ associate chat, channel log cards and plain-language visit logs.
import { describe, expect, test } from "vitest";
import { A, approvalBlocks, approvalLogBlocks, chatButton, chatModal, questionBlocks } from "../convex/approvals/ui";
import { visitLogBlocks } from "../convex/collections/ui";

const approval = (over: Record<string, unknown> = {}): any => ({
  _id: "a1",
  _creationTime: 0,
  workitemId: "04i1",
  processInstanceId: "04g1",
  processName: "Opportunity Credit Review Approval",
  targetId: "006X",
  targetType: "Opportunity",
  targetName: "Kavya Enterprises — Loan Against Property",
  actorSfId: "005A",
  actorName: "Approver",
  actorType: "User",
  submitterSfId: "005S",
  submitterName: "Namit Dasappanavar",
  status: "notified",
  approverSlackIds: ["U_APPROVER"],
  messages: [{ channel: "D1", ts: "1.1", slackUserId: "U_APPROVER" }],
  updatedAt: 0,
  ...over,
});
const detail: any = {
  recordUrl: "https://sf/006X",
  fields: [{ label: "Loan amount", value: "₹62,00,000" }, { label: "Deviation", value: "Loan is 78% of property value (limit 75%)" }],
  justification: "Prime-location property.",
  history: [],
  documents: [{ title: "property valuation.pdf", url: "#" }],
  stepLabel: "Level 1",
};
const flat = (blocks: any[]) => JSON.stringify(blocks);

describe("chat with associate", () => {
  test("approval card offers a chat button named after the submitter", () => {
    const actions = approvalBlocks({ title: "Credit deviation approval", approval: approval(), detail, offsetMinutes: 330 }).find((b) => b.type === "actions");
    const chat = actions.elements.find((e: any) => e.action_id === A.chatOpen);
    expect(chat.text.text).toBe("💬 Chat with Namit");
    expect(chat.value).toBe("a1");
  });
  test("no chat button when Salesforce does not say who submitted", () => {
    expect(chatButton(approval({ submitterSfId: undefined }))).toBeNull();
  });
  test("chat modal explains the conversation is private and saved in Salesforce", () => {
    const m = chatModal(approval());
    expect(m.callback_id).toBe(A.chatSubmit);
    expect(flat(m.blocks)).toContain("Only the two of you see the conversation");
  });
  test("question reaches the associate with a reply button that knows the approver", () => {
    const b = questionBlocks({ approval: approval(), detail, fromSlackId: "U_APPROVER", question: "Is the valuation <recent>?", approverSlackId: "U_APPROVER" });
    expect(flat(b)).toContain("&lt;recent&gt;");
    const reply = b.find((x) => x.type === "actions").elements[0];
    expect(JSON.parse(reply.value)).toEqual({ approvalId: "a1", approverSlackId: "U_APPROVER" });
  });
});

describe("channel log cards", () => {
  test("routed request shows amount, deviation, justification and documents", () => {
    const text = flat(approvalLogBlocks({ kind: "routed", approval: approval({ sfCreatedAt: Date.UTC(2026, 10, 27, 5, 0) }), detail, offsetMinutes: 330, approverSlackIds: ["U_APPROVER"] }));
    for (const s of ["New request for review", "₹62,00,000", "78% of property value", "Prime-location", "1 document"]) expect(text).toContain(s);
  });
  test("visit log uses plain language and never shows raw errors", () => {
    const v: any = {
      _id: "v1", dayKey: "2026-11-27", agentSlackId: "U1", loanNumber: "L1", customerName: "Ganesh Pawar", product: "Used Car Loan",
      dpd: 33, overdueAmount: 15800, outcome: "NOT_AVAILABLE", outcomeDetails: { revisitDate: "2026-11-28" }, status: "failed", lastError: "INVALID_FIELD: boom",
    };
    const failed = flat(visitLogBlocks({ visit: v, ok: false, links: [], hadWarnings: false, simulated: false, offsetMinutes: 330 }));
    expect(failed).not.toContain("INVALID_FIELD");
    expect(failed).toContain("Nothing was recorded in Salesforce");
    const ok = flat(visitLogBlocks({ visit: { ...v, status: "logged" }, ok: true, links: [], hadWarnings: false, simulated: false, offsetMinutes: 330 }));
    expect(ok).toContain("Revisit reminder set for the associate");
    expect(ok).not.toMatch(/partner agent/i);
  });
});
