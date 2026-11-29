"""
Demo applicants for the HFC Document Collection Agent (Agentforce).

The agent's flow is PAN -> Aadhaar -> RC. Once an application has been walked
through, Aadhaar_Status__c and RC_Status__c are both "Verified" and the agent
answers "All documents are already collected" — the application is used up.
This keeps a bench of fresh applications and puts them back to the start.

    python agentforce_demo_kit.py              # show where every demo application stands
    python agentforce_demo_kit.py --setup      # create any that are missing (safe to re-run)
    python agentforce_demo_kit.py --reset      # put every demo application back to Pending
    python agentforce_demo_kit.py --reset ABCPV1234K   # reset just one, by PAN

Reset only clears the status and RC fields. Files the agent already filed
("Aadhaar - <PAN>", "RC - <PAN>") stay on the application; the agent skips
filed documents, so they never get picked up again.

The matching specimen Aadhaar and RC images live in DEMO_KIT_DIR.
"""
import os
import sys

import requests

from sf_auth import get_salesforce_token

API_VERSION = os.environ.get("SF_API_VERSION", "v61.0")
DEMO_KIT_DIR = os.path.join(os.path.expanduser("~"), "Downloads", "hfc-agentforce-demo-kit")

# PAN format: 5 letters, 4 digits, 1 letter. 4th letter P = individual,
# 5th = surname initial — the same shape a real PAN has.
APPLICANTS = [
    {"pan": "ABCPV1234K", "name": "Rahul Verma", "product": "Two-Wheeler Loan", "amount": 95000,
     "vehicle": "Hero Splendor Plus", "reg": "MH12AB1234"},
    {"pan": "BKSPS6137M", "name": "Priya Sharma", "product": "Two-Wheeler Loan", "amount": 105000,
     "vehicle": "Hero Destini 125", "reg": "MH12QW7713"},
    {"pan": "CRDPM7356Q", "name": "Arjun Mehta", "product": "Used Car Loan", "amount": 420000,
     "vehicle": "Maruti Suzuki Swift VXI", "reg": "MH02DK5521"},
    {"pan": "DLMPN2049H", "name": "Kavita Nair", "product": "Two-Wheeler Loan", "amount": 88000,
     "vehicle": "Hero HF Deluxe", "reg": "UP32KL6604"},
    {"pan": "EHTPS9163R", "name": "Imran Siddiqui", "product": "Two-Wheeler Loan", "amount": 138000,
     "vehicle": "Hero Xtreme 160R", "reg": "UP32HN2290"},
    {"pan": "FNWPK5578B", "name": "Sneha Kulkarni", "product": "Used Car Loan", "amount": 365000,
     "vehicle": "Hyundai i20 Sportz", "reg": "MH12TR3047"},
]

RC_FIELDS = [
    "RC_Owner_Name__c", "RC_Registration_Number__c", "RC_Vehicle_Make__c", "RC_Vehicle_Model__c",
    "RC_Chassis_Number__c", "RC_Engine_Number__c", "RC_Manufacture_Year__c",
    "RC_Manufacture_Month__c", "RC_Extracted_On__c", "RC_Extraction_Notes__c",
]


class Org:
    def __init__(self):
        token = get_salesforce_token()
        if "access_token" not in token:
            sys.exit(f"Salesforce auth failed: {token.get('error_description') or token.get('error')}")
        self.base = f"{token['instance_url']}/services/data/{API_VERSION}"
        self.headers = {"Authorization": f"Bearer {token['access_token']}",
                        "Content-Type": "application/json"}

    def query(self, soql):
        r = requests.get(f"{self.base}/query", headers=self.headers, params={"q": soql}, timeout=30)
        r.raise_for_status()
        return r.json()["records"]

    def create(self, sobject, body):
        r = requests.post(f"{self.base}/sobjects/{sobject}/", headers=self.headers, json=body, timeout=30)
        if r.status_code >= 400:
            sys.exit(f"Could not create {sobject}: {r.text}")
        return r.json()["id"]

    def update(self, sobject, record_id, body):
        r = requests.patch(f"{self.base}/sobjects/{sobject}/{record_id}", headers=self.headers,
                           json=body, timeout=30)
        if r.status_code >= 400:
            sys.exit(f"Could not update {sobject} {record_id}: {r.text}")

    def record_type(self, sobject, developer_name):
        rows = self.query(f"SELECT Id FROM RecordType WHERE SobjectType = '{sobject}' "
                          f"AND DeveloperName = '{developer_name}' LIMIT 1")
        return rows[0]["Id"] if rows else None


def _applications(org, pans):
    pan_list = ",".join(f"'{p}'" for p in pans)
    rows = org.query(
        "SELECT Id, Name, PAN_Number__c, Aadhaar_Status__c, RC_Status__c, "
        "Document_Checklist_Status__c, IsClosed FROM Opportunity "
        f"WHERE PAN_Number__c IN ({pan_list}) ORDER BY IsClosed ASC, CreatedDate DESC"
    )
    by_pan = {}
    for row in rows:
        by_pan.setdefault(row["PAN_Number__c"], row)  # same pick as the agent: open, newest
    return by_pan


def status(org):
    apps = _applications(org, [a["pan"] for a in APPLICANTS])
    print(f"\n{'PAN':12s} {'Applicant':16s} {'Aadhaar':9s} {'RC':9s} {'Checklist':11s} Ready?")
    for a in APPLICANTS:
        app = apps.get(a["pan"])
        if not app:
            print(f"{a['pan']:12s} {a['name']:16s} {'—':9s} {'—':9s} {'—':11s} missing (run --setup)")
            continue
        aadhaar = app["Aadhaar_Status__c"] or "Pending"
        rc = app["RC_Status__c"] or "Pending"
        ready = aadhaar == "Pending" and rc == "Pending"
        print(f"{a['pan']:12s} {a['name']:16s} {aadhaar:9s} {rc:9s} "
              f"{(app['Document_Checklist_Status__c'] or 'Pending'):11s} "
              f"{'yes' if ready else 'USED — run --reset ' + a['pan']}")
    print(f"\nSpecimen documents: {DEMO_KIT_DIR}")


def setup(org):
    apps = _applications(org, [a["pan"] for a in APPLICANTS])
    account_rt = org.record_type("Account", "Business_Account")
    opp_rt = org.record_type("Opportunity", "Mortex_Opportunity")
    for a in APPLICANTS:
        if a["pan"] in apps:
            print(f"  {a['pan']}  {a['name']:16s} exists — skipped")
            continue
        account = {"Name": a["name"], "CurrencyIsoCode": "INR"}
        if account_rt:
            account["RecordTypeId"] = account_rt
        account_id = org.create("Account", account)
        opp = {
            "Name": f"{a['name']} - {a['product']}",
            "AccountId": account_id,
            "StageName": "Prospecting",
            "CloseDate": "2026-12-31",
            "Amount": a["amount"],
            "CurrencyIsoCode": "INR",
            "PAN_Number__c": a["pan"],
            "Aadhaar_Status__c": "Pending",
            "RC_Status__c": "Pending",
            "Document_Checklist_Status__c": "Pending",
        }
        if opp_rt:
            opp["RecordTypeId"] = opp_rt
        org.create("Opportunity", opp)
        print(f"  {a['pan']}  {a['name']:16s} created")


def reset(org, only_pan=None):
    pans = [only_pan.upper()] if only_pan else [a["pan"] for a in APPLICANTS]
    apps = _applications(org, pans)
    body = {"Aadhaar_Status__c": "Pending", "RC_Status__c": "Pending",
            "Document_Checklist_Status__c": "Pending", **{f: None for f in RC_FIELDS}}
    for pan in pans:
        app = apps.get(pan)
        if not app:
            print(f"  {pan}  not found — skipped")
            continue
        org.update("Opportunity", app["Id"], body)
        print(f"  {pan}  {app['Name']} — back to Pending")


if __name__ == "__main__":
    args = sys.argv[1:]
    org = Org()
    if "--setup" in args:
        setup(org)
    elif "--reset" in args:
        rest = [x for x in args if x != "--reset"]
        reset(org, rest[0] if rest else None)
    status(org)
