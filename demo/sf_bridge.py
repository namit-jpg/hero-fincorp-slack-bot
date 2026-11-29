"""
Salesforce is the system of record. Slack is the interaction layer.

Every write in this demo goes through here, so there is exactly one place that
answers "where does the data actually live". Each call produces a SyncRecord —
the literal REST method, path and body — which the bot posts into
#salesforce-sync-log. The customer can therefore watch the write-back happen
rather than take it on trust.

Modes (SF_WRITE_MODE)
  simulate — (default) build and show the exact REST call, do not send it.
             Used because the custom objects below are not yet deployed in the
             demo org; nothing about the flow changes when they are.
  live     — actually send it, using the JWT Bearer connection in sf_auth.py.

Nothing here writes a Slack-side copy of a loan record. Slack holds the
conversation and the action; Salesforce holds the record.
"""
import os
import time

import requests
from dotenv import load_dotenv

from audit_log import log_action

load_dotenv()

WRITE_MODE = os.environ.get("SF_WRITE_MODE", "simulate").strip().lower()
API_VERSION = os.environ.get("SF_API_VERSION", "v61.0")

# Object API names, overridable so the same code points at whatever the HFCL
# org actually calls these once they are built.
VISIT_OBJECT = os.environ.get("HFC_SF_VISIT_OBJECT", "Collections_Visit__c")
PTP_OBJECT = os.environ.get("HFC_SF_PTP_OBJECT", "Promise_To_Pay__c")
CASE_OBJECT = os.environ.get("HFC_SF_CASE_OBJECT", "Case")
APPROVAL_OBJECT = os.environ.get("HFC_SF_APPROVAL_OBJECT", "Credit_Approval_Request__c")
TASK_OBJECT = os.environ.get("HFC_SF_TASK_OBJECT", "Task")

# The org has multi-currency on and USD as its corporate currency, so amounts
# written without a currency would be stamped USD and shown as $. Hero FinCorp
# lends in rupees, so every write carries the currency explicitly.
RECORD_CURRENCY = os.environ.get("HFC_SF_CURRENCY", "INR").strip().upper()


class SyncRecord:
    """One Salesforce interaction, in a form that can be shown on screen."""

    def __init__(self, direction, method, path, body=None, note=""):
        self.direction = direction  # "read" or "write"
        self.method = method
        self.path = path
        self.body = body or {}
        if direction == "write" and RECORD_CURRENCY:
            self.body.setdefault("CurrencyIsoCode", RECORD_CURRENCY)
        self.note = note
        self.sent = False
        self.result = None
        self.error = None

    def as_curl_ish(self):
        lines = [f"{self.method} /services/data/{API_VERSION}{self.path}"]
        if self.body:
            for key, value in self.body.items():
                lines.append(f"  {key}: {value}")
        return "\n".join(lines)

    def status_line(self):
        if self.error:
            return f"❌ Salesforce error — {self.error}"
        if self.sent:
            record_id = (self.result or {}).get("id", "")
            return f"✅ Written to Salesforce{f' — record {record_id}' if record_id else ''}"
        return "🟡 Simulated — exact call shown above; not sent (SF_WRITE_MODE=simulate)"


def _send(record):
    """Execute a SyncRecord against the org. Only called in live mode."""
    from sf_auth import get_salesforce_token

    token = get_salesforce_token()
    if "access_token" not in token:
        record.error = token.get("error_description") or token.get("error") or "authentication failed"
        return record

    url = f"{token['instance_url']}/services/data/{API_VERSION}{record.path}"
    headers = {"Authorization": f"Bearer {token['access_token']}", "Content-Type": "application/json"}

    # This machine's network drops connections and fails DNS lookups
    # intermittently (seen repeatedly on the Slack socket too — see the
    # ConnectionResetError / getaddrinfo entries in the bot's console log).
    # A connection-level failure is usually a transient blip, not a real
    # rejection, so it gets one retry before being reported as an error.
    attempts = 2
    last_exc = None
    for attempt in range(1, attempts + 1):
        try:
            response = requests.request(record.method, url, headers=headers, json=record.body or None, timeout=20)
            last_exc = None
            break
        except requests.RequestException as exc:
            last_exc = exc
            if attempt < attempts:
                print(f"[sf_bridge] Salesforce request failed (attempt {attempt}/{attempts}), retrying: {exc}")
                time.sleep(1)

    if last_exc is not None:
        # A connection-level failure (timeout, DNS, refused) carries the raw
        # host/port in its message — fine in a server log, not fine posted
        # into a customer-facing Slack channel. Salesforce's own HTTP error
        # responses below are handled separately.
        print(f"[sf_bridge] Salesforce request failed after {attempts} attempts: {last_exc}")
        record.error = "could not reach Salesforce — the record was not written. It can be retried."
        return record

    payload = response.json() if response.content else {}
    if response.status_code >= 400:
        detail = payload[0] if isinstance(payload, list) and payload else payload
        # The Salesforce error code/message is genuinely useful for
        # debugging why a write failed, but it is API/schema detail (field
        # names, error codes) that has no business in a Slack channel —
        # print it for whoever runs the bot, show a plain notice elsewhere.
        print(f"[sf_bridge] Salesforce rejected the write — HTTP {response.status_code}: {detail}")
        record.error = "the write was rejected — the record was not saved. It can be retried."
    else:
        record.sent = True
        record.result = payload if isinstance(payload, dict) else {"records": payload}
    return record


def _run(record, audit_action, loan_id, actor):
    if WRITE_MODE == "live" and record.direction == "write":
        _send(record)
    log_action(audit_action, loan_id, actor, record.as_curl_ish())
    return record


# ---------- Reads: assignments flow Salesforce -> Slack ----------

def read_assignments_query(agent_id):
    """The SOQL that produces one agent's day. Shown in the demo, not guessed at."""
    return SyncRecord(
        "read", "GET",
        f"/query?q=SELECT+Id,Loan__c,Borrower__c,DPD__c,Amount_Overdue__c+FROM+{TASK_OBJECT}"
        f"+WHERE+Assigned_Partner_Agent__c='{agent_id}'+AND+Status='Open'+AND+ActivityDate=TODAY",
        note=f"Only {agent_id}'s open visits for today are pulled into Slack — not the book.",
    )


# ---------- Writes: outcomes flow Slack -> Salesforce ----------

def write_visit_outcome(task_id, loan_id, outcome, fields, actor):
    body = {"Visit_Task__c": task_id, "Loan__c": loan_id, "Outcome__c": outcome,
            "Logged_By_Partner_Agent__c": actor, **fields}
    record = SyncRecord("write", "POST", f"/sobjects/{VISIT_OBJECT}/", body,
                        note="Visit outcome recorded against the loan in Salesforce.")
    return _run(record, "SF_WRITE_VISIT", loan_id, actor)


def write_promise_to_pay(task_id, loan_id, amount, promised_date, mode, actor):
    body = {"Visit_Task__c": task_id, "Loan__c": loan_id, "Promised_Amount__c": amount,
            "Promised_Date__c": promised_date, "Payment_Mode__c": mode,
            "Captured_By_Partner_Agent__c": actor, "Status__c": "Open"}
    record = SyncRecord("write", "POST", f"/sobjects/{PTP_OBJECT}/", body,
                        note="Promise to pay stored in Salesforce; the Slack reminder is derived from it.")
    return _run(record, "SF_WRITE_PTP", loan_id, actor)


def write_escalation_case(loan_id, reason, actor, bucket, dpd):
    body = {"Subject": f"Collections refusal — {loan_id}", "Origin": "Slack",
            "Type": "Collections Escalation", "Priority": "High",
            "Description": reason, "Loan__c": loan_id, "Bucket__c": bucket,
            "DPD__c": dpd, "Reported_By__c": actor}
    record = SyncRecord("write", "POST", f"/sobjects/{CASE_OBJECT}/", body,
                        note="Refusal opens a Case for internal legal/ops. The agent never sees the Case.")
    return _run(record, "SF_WRITE_ESCALATION", loan_id, actor)


def write_revisit(task_id, loan_id, revisit_date, actor):
    # Upsert on the external id rather than PATCH on a Salesforce record id: the
    # demo's task references (SFT-0001…) are the partner system's ids, not
    # Salesforce ids, so this both finds an existing Task and creates one the
    # first time a revisit is logged against it.
    body = {"Subject": f"Collections visit — {loan_id}",
            "Status": "Revisit Scheduled", "ActivityDate": revisit_date,
            "Loan__c": loan_id, "Last_Attempt_By__c": actor}
    record = SyncRecord("write", "PATCH", f"/sobjects/{TASK_OBJECT}/Visit_Task_Ref__c/{task_id}", body,
                        note="The same Salesforce Task is rescheduled — no duplicate record is created.")
    return _run(record, "SF_WRITE_REVISIT", loan_id, actor)


def write_approval_decision(request_id, loan_id, level, decision, approver, comment):
    body = {"Loan__c": loan_id, "Approval_Level__c": level, "Decision__c": decision,
            "Decided_By__c": approver, "Decision_Comment__c": comment,
            "Decided_In__c": "Slack"}
    record = SyncRecord("write", "PATCH", f"/sobjects/{APPROVAL_OBJECT}/Request_Id__c/{request_id}", body,
                        note="The decision lands on the originating LOS request; the requester is notified from there.")
    return _run(record, "SF_WRITE_APPROVAL", loan_id, approver)


def write_nudge_event(agent_id, nudge_key, actor="system"):
    body = {"Partner_Agent__c": agent_id, "Nudge_Type__c": nudge_key,
            "Channel__c": "Slack"}
    record = SyncRecord("write", "POST", "/sobjects/Agent_Nudge__c/", body,
                        note="Nudges are logged too, so 'was the agent chased?' is answerable from Salesforce.")
    return _run(record, "SF_WRITE_NUDGE", "-", actor)


# ---------- Live connectivity proof ----------

def probe():
    """
    Real call against the org, used in the demo to show the connection is not a
    mock. Uses /limits because it needs no custom schema.
    """
    from sf_auth import get_salesforce_token

    token = get_salesforce_token()
    if "access_token" not in token:
        return False, token.get("error_description") or token.get("error") or "auth failed", None

    url = f"{token['instance_url']}/services/data/{API_VERSION}/limits"
    try:
        response = requests.get(url, headers={"Authorization": f"Bearer {token['access_token']}"}, timeout=20)
        if response.status_code >= 400:
            return False, f"HTTP {response.status_code} — {response.text[:200]}", token.get("instance_url")
        limits = response.json()
        api_used = limits.get("DailyApiRequests", {})
        return True, f"API calls used today: {api_used.get('Max', 0) - api_used.get('Remaining', 0)} of {api_used.get('Max', 0)}", token.get("instance_url")
    except requests.RequestException as exc:
        return False, str(exc), token.get("instance_url")


if __name__ == "__main__":
    ok, detail, instance = probe()
    print("SALESFORCE CONNECTION:", "OK" if ok else "FAILED")
    print("instance_url:", instance)
    print(detail)
    print("write mode:", WRITE_MODE)
