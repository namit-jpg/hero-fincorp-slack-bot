import { describe, expect, test } from "vitest";
import { DEFAULT_RECIPES, loadConfig, normalisePem } from "../convex/lib/config";
import { mapAllocationCsv, parseCsv } from "../convex/lib/csv";
import { renderRecipe, renderValue } from "../convex/lib/recipes";
import { buildJwtAssertion, bytesToBase64, readPath, soqlString } from "../convex/lib/salesforce";
import { computeSlackSignature, verifySlackRequest } from "../convex/lib/slackVerify";
import { addDays, dayKey, formatDate, formatDateTime, inr, localTimeOnDay, parseSfDateTime } from "../convex/lib/time";

const IST = 330;

describe("time", () => {
  test("dates render as dd MMM yyyy", () => {
    expect(formatDate("2026-11-14")).toBe("14 Nov 2026");
    expect(formatDate("2026-09-25T06:13:48.000+0000")).toBe("25 Sep 2026");
    expect(formatDate(undefined)).toBe("");
  });
  test("day key follows IST, not UTC", () => {
    // 20:00 UTC on 13 Nov is 01:30 IST on 14 Nov.
    expect(dayKey(Date.UTC(2026, 10, 13, 20, 0), IST)).toBe("2026-11-14");
    expect(dayKey(Date.UTC(2026, 10, 13, 18, 0), IST)).toBe("2026-11-13");
  });
  test("local time on day round-trips", () => {
    const t = localTimeOnDay("2026-11-14", "09:30", IST);
    expect(t).toBe(Date.UTC(2026, 10, 14, 4, 0));
    expect(formatDateTime(t, IST)).toBe("14 Nov 2026, 09:30");
  });
  test("addDays crosses month and year", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });
  test("rupees use Indian grouping", () => {
    expect(inr(4500)).toBe("₹4,500");
    expect(inr(124000)).toBe("₹1,24,000");
    expect(inr(8132800)).toBe("₹81,32,800");
    expect(inr(1234.5)).toBe("₹1,234.50");
    expect(inr(undefined)).toBe("—");
  });
  test("Salesforce datetimes parse", () => {
    expect(parseSfDateTime("2026-09-25T06:13:48.000+0000")).toBe(Date.UTC(2026, 8, 25, 6, 13, 48));
  });
});

describe("Slack signature", () => {
  const secret = "8f742231b10e8888abcd99yyyzzz85a5";
  test("accepts a correctly signed request", async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const body = "token=x&team_id=T1";
    const signature = await computeSlackSignature(secret, ts, body);
    expect(await verifySlackRequest({ signingSecret: secret, timestamp: ts, signature, body })).toEqual({ ok: true });
  });
  test("rejects tampering, staleness and a missing secret", async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = await computeSlackSignature(secret, ts, "a=1");
    expect((await verifySlackRequest({ signingSecret: secret, timestamp: ts, signature, body: "a=2" })).ok).toBe(false);
    const old = String(Math.floor(Date.now() / 1000) - 600);
    const oldSig = await computeSlackSignature(secret, old, "a=1");
    expect(await verifySlackRequest({ signingSecret: secret, timestamp: old, signature: oldSig, body: "a=1" })).toEqual({ ok: false, reason: "stale timestamp" });
    expect((await verifySlackRequest({ signingSecret: undefined, timestamp: ts, signature, body: "a=1" })).ok).toBe(false);
  });
});

describe("Salesforce JWT", () => {
  test("RS256 assertion verifies against the public key", async () => {
    const pair = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    const pem = `-----BEGIN PRIVATE KEY-----\n${bytesToBase64(pkcs8).match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----`;
    const jwt = await buildJwtAssertion({ consumerKey: "CK", username: "u@hfc.com", audience: "https://login.salesforce.com", privateKeyPem: pem, nowSeconds: 1000 });
    const [h, p, s] = jwt.split(".");
    const dec = (x: string) => JSON.parse(atob(x.replace(/-/g, "+").replace(/_/g, "/")));
    expect(dec(h)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(dec(p)).toEqual({ iss: "CK", sub: "u@hfc.com", aud: "https://login.salesforce.com", exp: 1180 });
    const sig = Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "==".slice(0, (4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, sig, new TextEncoder().encode(`${h}.${p}`));
    expect(ok).toBe(true);
  });
  test("PKCS#1 keys get a clear conversion message", async () => {
    await expect(
      buildJwtAssertion({ consumerKey: "c", username: "u", audience: "a", privateKeyPem: "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----" }),
    ).rejects.toThrow(/openssl pkcs8/);
  });
  test("base64 matches the platform", () => {
    for (const len of [0, 1, 2, 3, 4, 5, 100]) {
      const bytes = new Uint8Array(len).map((_, i) => (i * 37) % 256);
      expect(bytesToBase64(bytes)).toBe(btoa(String.fromCharCode(...bytes)));
    }
  });
  test("SOQL quoting escapes quotes and backslashes", () => {
    expect(soqlString("O'Brien")).toBe("'O\\'Brien'");
    expect(soqlString("a\\b")).toBe("'a\\\\b'");
  });
  test("readPath walks relationships", () => {
    expect(readPath({ What: { Name: "X" } }, "What.Name")).toBe("X");
    expect(readPath({ What: null }, "What.Name")).toBeUndefined();
  });
});

describe("config", () => {
  test("defaults are safe: simulate mode, IST, standard-object recipes", () => {
    const { config, problems } = loadConfig({});
    expect(config.salesforce.mode).toBe("simulate");
    expect(config.utcOffsetMinutes).toBe(330);
    expect(config.collections.source).toBe("upload");
    expect(config.collections.recipes).toEqual(DEFAULT_RECIPES);
    expect(problems).toContain("SLACK_BOT_TOKEN is not set");
  });
  test("live mode reports missing Salesforce settings", () => {
    const { problems } = loadConfig({ SF_MODE: "live" });
    expect(problems.join("\n")).toMatch(/SF_CONSUMER_KEY/);
  });
  test("sandbox login implies the test audience", () => {
    expect(loadConfig({ SF_LOGIN_URL: "https://test.salesforce.com" }).config.salesforce.audience).toBe("https://test.salesforce.com");
    expect(loadConfig({ SF_LOGIN_URL: "https://hfc.my.salesforce.com" }).config.salesforce.audience).toBe("https://login.salesforce.com");
  });
  test("recipe overrides merge per outcome; bad JSON is reported", () => {
    const { config } = loadConfig({ HFC_OUTCOME_RECIPES: JSON.stringify({ PTP: [{ object: "Promise_To_Pay__c", fields: { Loan__c: "{loanNumber}" } }] }) });
    expect(config.collections.recipes.PTP[0].object).toBe("Promise_To_Pay__c");
    expect(config.collections.recipes.PAID).toEqual(DEFAULT_RECIPES.PAID);
    expect(loadConfig({ HFC_OUTCOME_RECIPES: "{nope" }).problems.join()).toMatch(/not valid JSON/);
  });
  test("invalid nudge times are dropped and reported", () => {
    const { config, problems } = loadConfig({ HFC_NUDGE_TIMES: "18:00, 11:00, 25:99" });
    expect(config.collections.nudgeTimes).toEqual(["11:00", "18:00"]);
    expect(problems.join()).toMatch(/25:99/);
  });
  test("PEM accepted raw, with escaped newlines, or base64", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----";
    expect(normalisePem(pem)).toBe(pem);
    expect(normalisePem(pem.replace(/\n/g, "\\n"))).toBe(pem);
    expect(normalisePem(btoa(pem))).toBe(pem);
  });
});

describe("outcome recipes", () => {
  test("lone placeholders keep type; empty fields are dropped", () => {
    expect(renderValue("{amount}", { amount: 4500 })).toBe(4500);
    expect(renderValue("{recordId}", {})).toBeUndefined();
    expect(renderValue("Paid {amountDisplay} — {loanNumber}", { amountDisplay: "₹4,500", loanNumber: "L1" })).toBe("Paid ₹4,500 — L1");
  });
  test("default PTP task lands on the promised date and links the record", () => {
    const body = renderRecipe(DEFAULT_RECIPES.PTP[0], {
      loanNumber: "HFCL/TW/1",
      amountDisplay: "₹4,500",
      ptpDate: "2026-11-20",
      ptpDateDisplay: "20 Nov 2026",
      recordId: "006000000000001AAA",
      summary: "s",
    });
    expect(body).toMatchObject({ Subject: "Promise to pay ₹4,500 by 20 Nov 2026 — HFCL/TW/1", ActivityDate: "2026-11-20", WhatId: "006000000000001AAA" });
    expect(body).not.toHaveProperty("OwnerId");
  });
  test("subjects are capped at 255 characters", () => {
    const body = renderRecipe({ object: "Task", fields: { Subject: "{x}" } }, { x: "a".repeat(400) });
    expect((body.Subject as string).length).toBe(255);
  });
});

describe("allocation CSV", () => {
  test("parses quotes, commas and CRLF", () => {
    expect(parseCsv('a,b\r\n"x, y","he said ""hi"""\r\n')).toEqual([
      ["a", "b"],
      ["x, y", 'he said "hi"'],
    ]);
  });
  test("maps header aliases and numbers; reports bad rows", () => {
    const csv = [
      "Agent Email,Loan Number,Customer Name,DPD,Overdue Amount,SF_Record_Id",
      "Rakesh@Partner.com,HFCL/TW/1,Ramesh Kumar,42,\"₹4,500\",006000000000001AAA",
      ",HFCL/TW/2,No Agent,10,100,",
    ].join("\n");
    const { rows, errors } = mapAllocationCsv(csv);
    expect(rows).toEqual([
      { agentEmail: "rakesh@partner.com", agentSlackId: undefined, recordId: "006000000000001AAA", loanNumber: "HFCL/TW/1", customerName: "Ramesh Kumar", product: undefined, dpd: 42, bucket: undefined, overdueAmount: 4500, emiAmount: undefined, address: undefined, phone: undefined },
    ]);
    expect(errors[0]).toMatch(/Row 3/);
  });
  test("missing required columns are named", () => {
    expect(mapAllocationCsv("foo,bar\n1,2").errors.join()).toMatch(/loan_number.*customer_name.*agent_email/s);
  });
});
