# Demo runbook: Hero FinCorp, field collections and credit deviation approvals

This uses the **original "Hero Fincorp" Slack app** (Socket Mode) and the **WarpDrive Salesforce sandbox**. Everything runs on this laptop: a local Convex backend, plus a small bridge that relays the app's Socket Mode traffic into it. Nothing in the Slack app's connection settings changes.

| Who | Slack account | Salesforce user |
|---|---|---|
| Presenter: plays field collection associate, collections manager and credit approver | **Vance** (U09S0DD7M16) | Namit Dasappanavar |

On screen, Slack shows **@Vance** as the person deciding, while Salesforce's approval history shows **Namit Dasappanavar**. Both are the same presenter, linked on purpose. Say so if anyone asks.

---

## Before the call (10 minutes)

First time on this laptop? Do **[SETUP-NEW-LAPTOP.md](SETUP-NEW-LAPTOP.md)** first (`npm run demo:setup`).

1. Make sure the **old Python demo is not running**. Two Socket Mode clients on one app split the clicks between them.
2. Terminal 1. Leave this running for the whole call:
   ```bash
   npm run demo
   ```
   Wait for `[bridge …] connected to Slack` and `Convex functions ready!`.
3. Terminal 2. Resets and seeds **for today's date**, so run it on the day of the demo:
   ```bash
   npm run demo:seed
   ```
   Expect 8 visits allocated, "Added yesterday's missed visit for Ganesh Pawar", 5 deviations submitted, `routed: 5`, "Posted 4 earlier-today visit logs", and the last line "Sent the visit list".
4. Sign in to Slack as **Vance**. Sign in to the Salesforce sandbox in a browser tab.
5. Stop the laptop from sleeping. If it sleeps, the bridge reconnects on its own, but clicks during the gap are lost.

Re-run `npm run demo:seed` any time to start over. It deletes every message the demo posted and resubmits the approvals.

To add visits for extra days **without** resetting anything (no messages deleted, approvals untouched), for example today and tomorrow:
```bash
npx convex run admin/demo:allocateDays '{"presenterSlackId":"U09S0DD7M16","days":["2026-11-29","2026-11-30"]}'
```

**One presenter, several roles.** At the top of the Home tab, admins get a *Viewing as* dropdown: *Everything (presenter view)*, *Field collection associate*, *Collections manager*, *Credit approver* or *Showroom credit executive (KYC)*. Switch it before each part of the script so the screen shows only that person's work.

---

## Script

### 1. Field collection associate: the day's visits
1. Open the app's **Home** tab (sidebar → *Hero FinCorp Bot* → Home). It greets you, shows the day at a glance (visits logged, collected, credit requests waiting, team started), your visits with a progress bar, the credit requests waiting for you, the team view and the latest visit results. The same visit list also arrives as a DM.
2. **Start my day.** The button disappears, the Home tab shows the start time, and **#collections-control-room** gets "🟢 @Vance started their day at 09:42 · 8 visits assigned · ₹… overdue".
3. **Log outcome** on *Ramesh Kumar* → **Promised to pay**. The form shows only the fields for this outcome. Enter ₹4,500, a date 3 days out, and UPI → **Save to Salesforce**.
   - The modal confirms with links to the **Collections Visit** and **Promise to Pay** records. Open them in Salesforce.
   - About a minute later, the **promise-to-pay reminder** arrives as a DM. In production it arrives the day before, and again on the day.
4. Point out the validation: a promised date in the past, or more than 30 days out, is refused inline.
5. **Customer not available, twice:** **Log outcome** on *Ganesh Pawar* → **Customer not available**, revisit tomorrow. He was already missed yesterday (seeded), so **#collections-control-room** gets "🚪 Customer not available again … miss number 2", with both visit notes. The associate never had to report it.
6. Every outcome also posts a full visit card to **#salesforce-sync-log**.

### 2. Refusal → escalation
1. **Log outcome** on *Verma Traders* → **Refused to pay** → reason *Disputes the dues* → what the customer said → Save.
2. A **Case** is created in Salesforce (type *Collections Escalation*, origin *Slack*).
3. **#collections-legal-ops** gets the escalation card → **Take ownership**. The associate can't see this channel.
4. The manager gets a DM about the refusal.

### 3. Nudges and the manager view
- Back on the **Home** tab: the team view shows each associate's start time and progress, plus the latest visit results.
- **Run end-of-day nudge (18:00)** (Admin section of Home). The associate gets "Day closing: N visits not logged", and the manager gets the end-of-day team position.
- Talk track: in production these run on a schedule (11:00, 15:00, 18:00 IST) with no buttons.

### 4. Credit deviation approvals
1. Five approval cards are waiting in the DM, and each one is also logged in **#credit-deviation-approvals** with the applicant, amount, deviation, justification and documents. Open **Kavya Enterprises: Loan Against Property** and point out:
   - applicant, loan amount, deviation (*Loan is 78% of property value (limit 75%) · Income 12% below policy minimum*)
   - the RM's justification
   - attached documents (property valuation, ITR, bank statement), which open in Salesforce
2. **💬 Chat with Namit** (on the card or on Home): type a question, e.g. "Is the valuation less than 3 months old?" → Send. The submitting associate gets it as a DM with a **Reply** button; their answer appears in the thread under your approval card. Both lines are also saved on the Opportunity in Salesforce (Chatter). In the demo the submitter is the same person as the approver, so the question lands in your own DM; set `HFC_DEMO_ASSOCIATE_SLACK_ID` to a colleague's Slack ID to have them answer it.
3. **Reject** with no reason: blocked, because a reason is mandatory.
4. **Approve** with a comment. The card updates in place ("✅ Approved by @Vance …"), and the log goes to **#credit-deviation-approvals**.
5. In Salesforce, open the Opportunity → Approval History. It shows the decision and comment **under the approver's own user**, not an integration user.
6. **Live submission:** in Salesforce, open **Arjun Deshmukh: Two-Wheeler Loan** → **Submit for Approval** → choose *Namit Dasappanavar* as approver. In Slack, Home → **Check approvals now** (or wait up to 1 minute): the new card arrives.
7. **Decided outside Slack:** approve *Deepak Yadav* directly in Salesforce. Within a minute the Slack card changes to "Approved in Salesforce by …", so it can't be actioned twice.

### Talk track: security and data
- Salesforce stays the system of record. Slack holds only the conversation, plus the routing state for the day.
- Every request is verified and restricted to this workspace. Each associate can act only on their own visits, and approvers only on their own requests. All attempts, including refusals, go to an audit log.
- Salesforce access uses a certificate (JWT), never a password. Approvals are recorded under the approver's own Salesforce identity.

---

## Optional extras (all scopes are now granted)

- **Receipt photo:** on *Payment collected*, attach a photo or PDF. It's uploaded to Salesforce as a file on the Collections Visit record.
- **CSV allocation:** Home → **Upload allocation (CSV)**. Use `samples/allocation-sample.csv` with `agent_email` set to the presenter's Slack email. It replaces the visits not yet logged and sends the agent a fresh list.
- **`/hfc`:** `/hfc whoami` shows the Slack ↔ Salesforce link. `/hfc approvals` lists what's waiting, and `/hfc nudge 18:00` runs a nudge.

The app's Slack configuration lives in `slack-app/` (Slack CLI project). The previous manifest is saved in `slack-app/manifest.before.json`.

## If something goes wrong
| Symptom | Fix |
|---|---|
| Clicking does nothing | Check that terminal 1 shows `[bridge …]` lines. If not, restart `npm run demo` |
| Some clicks work, some don't | Another Socket Mode client is connected (the old demo). Stop it |
| An approval card says "Not available" | It's from an earlier seed. Re-run `npm run demo:seed` |
| An outcome shows "Not saved" | The Salesforce error is shown in the modal and in `#salesforce-sync-log`. Use **Retry** on the card |
