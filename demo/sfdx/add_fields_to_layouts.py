"""
Add the Slack-bot custom fields to each object's page layout.

Deploying a CustomField does not place it on any layout, so the record detail
pages come up showing only Name/Owner/system fields. This inserts one
"Hero FinCorp — Slack Bot" section per layout, ahead of System Information.

    ../venv/Scripts/python.exe add_fields_to_layouts.py
"""
import os
import sys

LAYOUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                          "force-app", "main", "default", "layouts")

SECTION_LABEL = "Hero FinCorp &#8212; Slack Bot"

# layout file -> fields to place, in display order
PLAN = {
    "Collections_Visit__c-Collections Visit Layout.layout-meta.xml": [
        "Visit_Task__c", "Loan__c", "Outcome__c", "Amount_Collected__c",
        "Payment_Mode__c", "Receipt_Number__c", "Logged_By_Partner_Agent__c",
    ],
    "Promise_To_Pay__c-Promise To Pay Layout.layout-meta.xml": [
        "Visit_Task__c", "Loan__c", "Promised_Amount__c", "Promised_Date__c",
        "Payment_Mode__c", "Status__c", "Captured_By_Partner_Agent__c",
    ],
    "Agent_Nudge__c-Agent Nudge Layout.layout-meta.xml": [
        "Partner_Agent__c", "Nudge_Type__c", "Channel__c",
    ],
    "Credit_Approval_Request__c-Credit Approval Request Layout.layout-meta.xml": [
        "Request_Id__c", "Loan__c", "Approval_Level__c", "Decision__c",
        "Decided_By__c", "Decision_Comment__c", "Decided_In__c",
    ],
    "Case-Case Layout.layout-meta.xml": [
        "Loan__c", "Bucket__c", "DPD__c", "Reported_By__c",
    ],
    "Task-Task Layout.layout-meta.xml": [
        "Visit_Task_Ref__c", "Loan__c", "Borrower__c", "Assigned_Partner_Agent__c",
        "DPD__c", "Amount_Overdue__c", "Last_Attempt_By__c",
    ],
}


def build_section(fields):
    """Two balanced columns, left column first."""
    half = (len(fields) + 1) // 2
    columns = [fields[:half], fields[half:]]

    out = ["    <layoutSections>",
           "        <customLabel>true</customLabel>",
           "        <detailHeading>true</detailHeading>",
           "        <editHeading>true</editHeading>",
           f"        <label>{SECTION_LABEL}</label>"]
    for column in columns:
        out.append("        <layoutColumns>")
        for field in column:
            out += ["            <layoutItems>",
                    "                <behavior>Edit</behavior>",
                    f"                <field>{field}</field>",
                    "            </layoutItems>"]
        out.append("        </layoutColumns>")
    out += ["        <style>TwoColumnsTopToBottom</style>",
            "    </layoutSections>"]
    return "\n".join(out) + "\n"


def main():
    failures = []
    for filename, fields in PLAN.items():
        path = os.path.join(LAYOUT_DIR, filename)
        if not os.path.exists(path):
            failures.append(f"{filename}: not retrieved")
            continue

        source = open(path, encoding="utf-8").read()
        if SECTION_LABEL in source:
            print(f"  {filename}: section already present, skipped")
            continue

        # Place the new section directly before System Information so the
        # bot's data reads above the audit fields.
        anchor = source.find("    <layoutSections>\n        <customLabel>false</customLabel>"
                             "\n        <detailHeading>false</detailHeading>"
                             "\n        <editHeading>true</editHeading>"
                             "\n        <label>System Information</label>")
        if anchor == -1:
            # No System Information section — append after the final one instead.
            anchor = source.rfind("    </layoutSections>\n")
            if anchor == -1:
                failures.append(f"{filename}: no <layoutSections> to anchor to")
                continue
            anchor += len("    </layoutSections>\n")

        source = source[:anchor] + build_section(fields) + source[anchor:]
        open(path, "w", encoding="utf-8").write(source)
        print(f"  {filename}: added {len(fields)} fields")

    if failures:
        print("\nFAILED:")
        for f in failures:
            print("  " + f)
        sys.exit(1)


if __name__ == "__main__":
    main()
