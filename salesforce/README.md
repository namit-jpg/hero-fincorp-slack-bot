# HFC Document Collection Agent (Agentforce)

An Agentforce **Employee agent** for Hero FinCorp's fourth use case: collect loan documents in a chat (Slack), file each one against the loan application (Opportunity) in Salesforce, and read the vehicle details off the RC.

Flow agreed with Hero FinCorp on the call of 23 Oct 2026:

1. The user gives the applicant's **PAN**. The agent validates it (format check, the rest is simulated) and finds the loan application by `PAN_Number__c`.
2. The agent asks for the **Aadhaar**. Validation is simulated; the file is filed as `Aadhaar - <PAN>`.
3. The agent asks for the **RC**. The `HFC_RC_Extraction` prompt template reads the file, the details are saved on the Opportunity, and the file is filed as `RC - <PAN>`.
4. Once both are verified, `Document_Checklist_Status__c` is **Complete**.

Org: WarpDrive Hero FinCorp demo org (`wa1787636881209`), CLI alias `hfc-web`.

## What's in here

| Path | What it is |
|---|---|
| `force-app/main/default/aiAuthoringBundles/HFC_Document_Collection_Agent/` | The agent, in Agent Script |
| `force-app/main/default/genAiPromptTemplates/HFC_RC_Extraction…` | Flex prompt template: Hero FinCorp's RC OCR prompt + JSON output, File input, GPT-4o |
| `force-app/main/default/classes/HFC_*Action.cls` | Agent actions: verify PAN, record Aadhaar, extract RC |
| `force-app/main/default/classes/HFC_DocAgentService.cls` | Shared logic: PAN lookup, file resolution and filing, RC JSON parsing, checklist |
| `force-app/main/default/objects/Opportunity/fields/` | PAN, Aadhaar/RC/checklist statuses, 8 RC fields, extraction notes and time |
| `force-app/main/default/permissionsets/HFC_Document_Agent…` | Field + Apex access and access to the agent |
| `force-app/main/default/layouts/Opportunity-SDO - Opportunity…` | Adds the "Loan Documents (KYC & RC)" section |
| `samples/` | Scripts that draw a SPECIMEN RC and Aadhaar (fake data) for the demo |
| `scripts/reset-demo-application.apex` | Resets the demo application so the flow can run again |

## Which document gets processed

Each document action takes an optional `contentDocumentId`. If none is passed, it uses the **newest file on the Opportunity that isn't already filed** as Aadhaar or RC. So the flow works whichever way the file reaches Salesforce: passed by the agent, uploaded to the record, or sent by a custom Slack upload.

## Demo data

Loan application **Rahul Verma - Two-Wheeler Loan**, PAN **ABCPV1234K**. Use `samples/specimen-aadhaar-rahul-verma.png` and `samples/specimen-rc-MH12AB1234.png`. Reset afterwards:

```
sf apex run -o hfc-web -f scripts/reset-demo-application.apex
```

## Deploy and publish

```
sf project deploy start -o hfc-web -d force-app --test-level RunSpecifiedTests --tests HFC_DocAgentTest
sf agent validate authoring-bundle -o hfc-web --api-name HFC_Document_Collection_Agent
sf agent publish authoring-bundle -o hfc-web --api-name HFC_Document_Collection_Agent
sf agent activate -o hfc-web --api-name HFC_Document_Collection_Agent
```

Notes:
- Publishing needs a **web login** (`sf org login web`). The JWT login used by the Slack bot gets a 404 from the agent authoring API.
- `publish` can fail at its very last step ("Error authenticating with JWT") after the agent is already created. Check Setup → Agentforce Agents, then run `activate`.
- The prompt template's `activeVersionIdentifier` must match the deployed version, or the action fails with "No active template version".

## Slack

The agent declares a Slack connection in its Agent Script (`connection slack:`), which compiles to a `SurfaceAction__Slack` planner surface. That makes it available to deploy from the Slack side once the Hero FinCorp org is connected to the workspace. Every Slack user who uses it needs a linked Salesforce user with the `HFC_Document_Agent` permission set, which carries the agent access.

If the agent doesn't show up in Slack, check Setup → Slack → Slack Setup. `slackCapabilitiesEnabled` was off in this org on 23 Nov 2026. Turning it on means accepting Slack's terms in Setup.

## Test it without Slack

```
sf agent preview start -o hfc-web --authoring-bundle HFC_Document_Collection_Agent --use-live-actions
sf agent preview send -o hfc-web --session-id <id> --authoring-bundle HFC_Document_Collection_Agent -u "PAN is ABCPV1234K"
```
