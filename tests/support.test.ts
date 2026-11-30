import { describe, expect, test } from "vitest";
import { STARTER_KB } from "../convex/support/actions";
import { MATCH_THRESHOLD, score, tokens } from "../convex/support/model";

const best = (issue: string, kb: { title: string; symptoms: string; keywords: string[] }[]) =>
  kb.map((a) => ({ a, ...score(issue, a) })).sort((x, y) => y.score - x.score)[0];
const hits = (r: ReturnType<typeof best>) => r.score >= MATCH_THRESHOLD && r.matched.length >= 2;

describe("production support knowledge base matching", () => {
  test("a known upload error is answered from the knowledge base", () => {
    const r = best("Upload failed while attaching the customer's bank statement, it says file too large (413)", STARTER_KB);
    expect(r.a.title).toMatch(/file too large/);
    expect(hits(r)).toBe(true);
  });
  test("an issue the team has never seen goes to the support team", () => {
    const r = best("Loan application stuck after the vehicle valuation step — Submit to credit button is greyed out", STARTER_KB);
    expect(hits(r)).toBe(false);
  });
  test("once the fix is learned, the same problem is answered by the bot", () => {
    const issue = "Loan application stuck after the vehicle valuation step — Submit to credit button is greyed out";
    const cause = "Valuation report missing the valuer's licence number";
    const learned = { title: cause, symptoms: issue, keywords: [...new Set([...tokens(issue), ...tokens(cause)])] };
    const r = best("Submit to credit button disabled after vehicle valuation, can't move the file ahead", [...STARTER_KB, learned]);
    expect(r.a.title).toBe(cause);
    expect(hits(r)).toBe(true);
  });
  test("other known issues match on their own words", () => {
    expect(best("customer not getting the aadhaar otp for ekyc", STARTER_KB).a.title).toMatch(/OTP/);
    expect(best("CIBIL pull failing with ERR_BUREAU_504", STARTER_KB).a.title).toMatch(/bureau/i);
    expect(best("disbursal pending, NACH mandate still not registered", STARTER_KB).a.title).toMatch(/NACH/);
  });
});
