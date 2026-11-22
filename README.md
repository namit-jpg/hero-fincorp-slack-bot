# Hero FinCorp Assist: Slack × Salesforce POC

A Slack app for Hero FinCorp's POC, hosted on [Convex](https://convex.dev):

* **Field collections.** Field/contractor agents get their day's visits as a DM and in the app's Home tab. They log each outcome (payment collected, promised to pay, refused, not available) in a modal, and it's written to Salesforce with an optional receipt photo. Promises to pay and revisits get reminders. Refusals open a Case, post to the collections ops channel and DM the manager. Agents who haven't started, or haven't finished, are nudged, and managers get the end-of-day position.
* **Credit deviation approvals.** This is built on Hero FinCorp's existing Salesforce Approval Process, with no custom objects. Each pending work item reaches its approver (a user, or every member of a queue) as a DM with key fields, the RM's justification, earlier decisions and attached documents. Approve/Reject is recorded in Salesforce under the approver's own user. Multi-level processes simply move on to the next approver, the submitter is told the final outcome, and anything decided directly in Salesforce updates the Slack card.

**Running the client demo: set up a laptop with [docs/SETUP-NEW-LAPTOP.md](docs/SETUP-NEW-LAPTOP.md), then follow [docs/DEMO.md](docs/DEMO.md).** Installing for a client: see [docs/INSTALL.md](docs/INSTALL.md).

## Layout

```
convex/
  http.ts                 routes: /slack/events, /slack/interactivity, /slack/commands, /salesforce/approvals, /health
  crons.ts                approvals poll (1 min), collections checkpoints (5 min), housekeeping
  schema.ts               routing state only — Salesforce is the system of record
  slack/http.ts           signature check, workspace allow-list, 3-second acks, modals
  slack/dispatch.ts       slash command, events, slower button actions
  slack/home.ts           App Home per role (agent / approver / manager / admin)
  collections/            allocation (CSV or SOQL), outcome write-back, reminders, escalation, nudges
  approvals/              poll + reconcile, routing, decision as the approver
  core/                   identity (Slack ↔ Salesforce users), clients, audit/kv/token cache
  admin/setup.ts          healthCheck, setup, previewApprovals (run from the CLI)
  lib/                    config (all env parsing), Slack + Salesforce REST clients, JWT, CSV, recipes, IST dates
scripts/manifest.ts       Slack app manifest for a deployment URL
scripts/env-push.ts       load an env file into a Convex deployment
env/*.env.example         WarpDrive test workspace / Hero FinCorp production
samples/                  allocation CSV
tests/                    unit, Convex function and end-to-end flow tests
demo/                     the earlier Socket Mode demo (Python), kept for reference
```

## Develop

```bash
npm install
npx convex dev                 # dev deployment, hot reload
npm test                       # vitest: unit + convex-test + stubbed end-to-end flows
npm run typecheck
npm run health                 # health check against the dev deployment
```

Every date the app shows is in `dd MMM yyyy` format (e.g. 14 Nov 2026), and times are IST.
