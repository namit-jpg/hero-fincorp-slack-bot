# Hero FinCorp Slack POC: install runbook

Two use cases are in scope (agreed with Hero FinCorp):

1. **Field collections.** Contractor/field agents log visit outcomes (payment collected, promised to pay, refused, not available) in Slack. The outcomes are written to Salesforce, then reminders, nudges and refusal escalations follow automatically.
2. **Credit deviation approvals.** Requests from Hero FinCorp's existing Salesforce approval process reach the approver as a Slack DM. The approver approves or rejects there, and the decision is written back to Salesforce **under the approver's own user**.

"Get details of RC documents" (Agentforce agent with the existing prompt template) is Hero FinCorp's to deliver and is **not** part of this app.

---

## 0. How it fits together

```
Slack (HFC Enterprise org)  ──HTTPS──▶  Convex (this repo)  ──JWT Bearer──▶  Salesforce (HFC org)
  DMs, App Home, modals                   /slack/events                       Approval Process
  /hfc command                            /slack/interactivity                Task / Case / custom objects
                                          /slack/commands                     ContentVersion (photos)
                                          crons: approvals poll (1 min),
                                                 collections checkpoints (5 min)
```

* **One codebase, two Convex deployments.** `dev` serves the WarpDrive test workspace. `prod` serves Hero FinCorp. Only the environment variables differ, and nothing about a workspace lives in code.
* **There's no server to run.** Slack calls the Convex HTTPS endpoints directly (Socket Mode is off), and Convex runs the scheduled jobs.
* **Salesforce stays the system of record.** Convex holds only routing state: the day's allocation slice, which Slack message belongs to which approval work item, scheduled reminders, and an audit log.

---

## 1. One-time: create the Convex project (WarpDrive)

```bash
npm install
npx convex dev --once --configure new        # project: hero-fincorp-slack-poc -> creates the dev deployment
npx convex deploy                            # creates/updates the prod deployment
```

Write down both **HTTP Actions URLs** from the Convex dashboard (Settings → URL & Deploy Key). They look like `https://<name>.convex.site`.

> **Data residency: raise this with Hero FinCorp before the call.** Convex Cloud runs in the US (EU optional). The POC stores customer names, loan numbers, overdue amounts and agents' remarks in Convex. If HFC infosec requires Indian residency, run the [open-source Convex backend](https://github.com/get-convex/convex-backend) on HFC-approved infrastructure in India. The code doesn't change.

---

## 2. Test in the WarpDrive workspace first (dev deployment)

1. Generate the manifest with the **dev** URL and create a *new* Slack app from it in our workspace. Don't reuse the old Socket Mode demo app.
   ```bash
   npm run manifest -- --url https://<dev>.convex.site --channel-admin --out manifest.dev.json
   ```
2. Install it, then collect the bot token, signing secret, app ID and team ID.
3. Fill in `env/warpdrive-test.env` (copy it from the `.example`) and push it:
   ```bash
   cp env/warpdrive-test.env.example env/warpdrive-test.env
   npm run env:push -- env/warpdrive-test.env
   ```
4. Create the ops channels, then set the IDs it prints:
   ```bash
   npx convex run admin/setup:setup '{"createChannels": true}'
   npx convex env set HFC_ESCALATION_CHANNEL_ID C…
   npx convex env set HFC_APPROVALS_LOG_CHANNEL_ID C…
   ```
5. Run the health check until there are no **FAIL** lines:
   ```bash
   npm run health
   ```

### Test script (WarpDrive)

| # | Do | Expect |
|---|----|--------|
| 1 | Open the app's **Home** tab as an admin | Admin panel showing the environment, SF mode and last approvals check |
| 2 | `/hfc whoami` | Linked to your Salesforce user (sandbox) |
| 3 | Edit `samples/allocation-sample.csv` so `agent_email` = real Slack emails, then upload it from Home → **Upload allocation (CSV)** | Summary DM; each agent gets a **Your visits** DM |
| 4 | As an agent: **Start my day** → **Log outcome** → *Promised to pay* with a date 3 days out | Modal shows "Outcome saved" with Salesforce links. `Collections_Visit__c` + `Promise_To_Pay__c` exist in the sandbox. Reminder scheduled for the day before at 09:30 |
| 5 | Log *Refused to pay* | Case created; card in the escalation channel with **Take ownership**; manager DM |
| 6 | Try **Log outcome** on another agent's visit (second account) | "This visit is assigned to another agent" and an audit entry |
| 7 | `/hfc nudge 18:00` (admin) | Agents with pending visits get a DM, and managers get the end-of-day summary |
| 8 | In the sandbox, submit an Opportunity for *Opportunity Credit Review Approval* | Approver gets a DM within about 1 min, showing fields, justification and documents |
| 9 | **Reject** without a comment, then with one | Blocked without a comment. With one: SF shows *Rejected*, the card updates and the submitter gets a DM |
| 10 | Approve a different one **in Salesforce** directly | The Slack card changes to "Approved in Salesforce by …" |

Read-only previews you can run any time:
```bash
npx convex run admin/setup:previewApprovals '{"limit": 3}'   # what would be routed, nothing sent
npx convex logs                                              # live function logs
```

---

## 3. Before the call: what Hero FinCorp must do

Send them:
* `manifest.hfc.json`, generated with the **prod** URL:
  ```bash
  npm run manifest -- --url https://<prod>.convex.site --org-deploy --out manifest.hfc.json
  ```
  Leave out `--org-deploy` if they install to a single workspace instead of org-wide.
* `keys/hfc-server.crt`, a **new** certificate made just for HFC. Never reuse the sandbox key.
  ```bash
  mkdir -p keys && openssl req -x509 -newkey rsa:2048 -nodes -days 730 \
    -keyout keys/hfc-server.key -out keys/hfc-server.crt -subj "/CN=Hero FinCorp Slack POC"
  ```
  Only the `.crt` goes to HFC. The `.key` stays with us (it's git-ignored).

### HFC checklist: Slack (Enterprise org admin)
- [ ] api.slack.com/apps → **Create New App → From a manifest** → paste `manifest.hfc.json`
- [ ] Install, or approve org-wide and add it to the POC workspace
- [ ] Share: **Bot token** (`xoxb-…`), **Signing secret**, **App ID**, **workspace ID** (`T…`) and **Enterprise ID** (`E…`)
- [ ] Create a private channel for collections escalations (collections ops/legal), add the app, and share the channel ID
- [ ] Name the POC users: field agents, their manager(s), credit approvers, and RMs who submit deviations

### HFC checklist: Salesforce (org admin)
- [ ] **Connected app** with OAuth + "Use digital signatures" (upload `hfc-server.crt`), scopes `api` and `refresh_token, offline_access`. Set Permitted Users to **Admin approved users are pre-authorized**, then share the **Consumer Key**
- [ ] **Integration user** (API Enabled). It needs read access to the credit deviation object and its fields, `ProcessInstance*`, `User`, `GroupMember` and `ContentDocumentLink`, and create access on Task and Case (or the agreed collections objects) and ContentVersion. Share the **username**
- [ ] Pre-authorise the connected app for the **approvers'** profile/permission set, so decisions are recorded under the approver's name
- [ ] **Approval process API name(s)** for credit deviation, plus the fields an approver should see (e.g. amount, deviation type, CIBIL score)
- [ ] **Salesforce users for the POC agents and approvers** (HFC's "Salesforce user creation" step), with the **same email** as their Slack login. If the Slack login is an alias/UPN, fill in `FederationIdentifier` with it, or we link them with `/hfc link`
- [ ] Optional: where collection outcomes should live, if not a standard Task. That's a field mapping change only (`HFC_OUTCOME_RECIPES`)
- [ ] Optional: a Flow that calls `https://<prod>.convex.site/salesforce/approvals` with header `x-hfc-webhook-secret` when a deviation is submitted. It makes routing instant instead of up to 1 min

---

## 4. On the call: install only

```bash
cp env/hero-fincorp.env.example env/hero-fincorp.env       # fill in the [HFC] values
# SF_PRIVATE_KEY_FILE=keys/hfc-server.key
npm run env:push -- env/hero-fincorp.env --prod
npm run health -- --prod                                   # repeat until no FAIL
npx convex run admin/setup:previewApprovals '{"limit": 3}' --prod
```

Then in HFC's Slack:
1. Each POC user runs `/hfc whoami`. Fix anyone unlinked with `/hfc link @person sf.username` (admin).
2. **Approvals:** an RM submits a real deviation in Salesforce. The approver gets the DM and approves. Check the approval history in Salesforce: actor = the approver.
3. **Collections:** the manager uploads the day's allocation CSV (or, if the allocation is in Salesforce, set `HFC_ALLOCATION_SOURCE=salesforce` + `HFC_ALLOCATION_SOQL` + `HFC_ALLOCATION_FIELDS` and run `/hfc sync`). An agent logs a promise-to-pay and a refusal. Check the Task/Case in Salesforce and the escalation channel.

Nothing else is deployed on the call. The prod code is already live from `npx convex deploy`.

### If something fails on the call
| Symptom | Likely cause | Fix |
|---|---|---|
| Slack says the request URL didn't respond | Prod not deployed | `npx convex deploy` |
| Buttons do nothing; audit shows `slack.*.rejected` | Wrong signing secret, or team not in `SLACK_ALLOWED_TEAM_IDS` | Re-check both |
| Health: `invalid_grant user hasn't approved this consumer` | Connected app not pre-authorised for that user's profile | Add the profile/permission set on the connected app |
| Health: `invalid_grant audience is invalid` | Sandbox org | `SF_LOGIN_URL=https://test.salesforce.com` |
| Approver never gets a DM; admins told "no Slack account matches" | SF email ≠ Slack email | `/hfc link @approver sf.username` |
| Decision fails: "did not allow this app to act as you" | Approver's profile not pre-authorised | Pre-authorise it, or temporarily `SF_APPROVAL_FALLBACK_TO_INTEGRATION=true` |
| Outcome fails: `REQUIRED_FIELD_MISSING` / `INVALID_FIELD` | Recipe doesn't match HFC's object | Health check names the field. Fix `HFC_OUTCOME_RECIPES` |

### Switching parts off
```bash
npx convex env set HFC_APPROVALS_ENABLED false --prod
npx convex env set HFC_COLLECTIONS_ENABLED false --prod
npx convex env set SF_MODE simulate --prod      # build the Salesforce writes but don't send them
```

---

## 5. Configuration reference

| Variable | Purpose |
|---|---|
| `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` | Required |
| `SLACK_APP_ID`, `SLACK_ALLOWED_TEAM_IDS` | Reject requests from any other app or workspace |
| `SLACK_TEAM_ID` | Workspace ID for org-wide (Grid) installs |
| `HFC_ADMIN_SLACK_IDS` | Who can run admin commands and see the admin panel |
| `HFC_DEFAULT_MANAGER_SLACK_IDS` | Managers for agents whose Salesforce `ManagerId` doesn't resolve |
| `HFC_ESCALATION_CHANNEL_ID`, `HFC_APPROVALS_LOG_CHANNEL_ID`, `HFC_SF_SYNC_LOG_CHANNEL_ID` | Optional channels |
| `SF_MODE` | `live` · `simulate` (reads live, writes shown but not sent) · `off` |
| `SF_LOGIN_URL`, `SF_JWT_AUDIENCE`, `SF_CONSUMER_KEY`, `SF_INTEGRATION_USERNAME`, `SF_PRIVATE_KEY` | JWT Bearer connection (`SF_PRIVATE_KEY` must be PKCS#8 PEM. `env:push` reads it from `SF_PRIVATE_KEY_FILE`) |
| `SF_IDENTITY_MATCH`, `SF_USERNAME_SUFFIX` | How Slack users are matched to Salesforce users |
| `SF_ACT_AS_APPROVER`, `SF_APPROVAL_FALLBACK_TO_INTEGRATION`, `SF_ACT_AS_AGENT` | Whose name the write is recorded under |
| `HFC_APPROVAL_PROCESS_NAMES`, `HFC_APPROVAL_DISPLAY_FIELDS`, `HFC_APPROVAL_TITLE` | Which approvals reach Slack and what the card shows |
| `HFC_APPROVALS_BACKFILL_DAYS` | On first start, how far back pending requests are routed (default 7) |
| `HFC_ALLOCATION_SOURCE`, `HFC_ALLOCATION_SOQL`, `HFC_ALLOCATION_FIELDS` | Where the day's visits come from |
| `HFC_OUTCOME_RECIPES` | What each outcome creates in Salesforce (object + field templates) |
| `HFC_DAY_START`, `HFC_NUDGE_TIMES`, `HFC_REMINDER_TIME`, `HFC_WORK_DAYS`, `HFC_UTC_OFFSET_MINUTES` | Schedule (IST by default) |

Placeholders available in `HFC_OUTCOME_RECIPES`: `loanNumber customerName product dpd bucket overdueAmount recordId agentSfUserId agentName agentSlackId outcome outcomeLabel amount amountDisplay paymentMode receiptNumber ptpDate ptpDateDisplay refusalReason revisitDate revisitDateDisplay remarks visitDate visitDateDisplay loggedAtIso summary`. A field whose value renders empty is left out of the record.
