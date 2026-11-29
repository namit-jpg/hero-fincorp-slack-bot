# Voice capture for visit outcomes: feasibility

**Status:** not built. Presented in the deck as an "area of possibility" (slide 12).
**Asked for in:** demo review with Mohammed Junaid and Krishna, 29 Nov 2026.

## The idea

After a visit, the field collection associate speaks the outcome in their own language instead of typing it. The app turns the voice note into the outcome form (outcome, amount, date, reason, remarks), the associate confirms it with one tap, and the audio plus transcript are kept on the visit in Salesforce.

## Can it be done?

Yes, with parts that already exist:

| Step | How | Already in this app? |
|---|---|---|
| Record | Slack's built-in audio clip in the bot's DM (mobile and desktop) | Slack feature; the bot already receives DM files (`files:read`, `message.im`) |
| Get the audio | Download the clip through the Slack Files API | Yes: `slack.download()` is used for receipt photos |
| Transcribe | A speech-to-text service that handles Hindi, Marathi, Kannada, Tamil and Indian English | **No.** Needs a provider (Salesforce/Agentforce speech, Google, Azure, or an Indian-language specialist) |
| Fill the form | Agentforce or a prompt template maps the transcript to the outcome fields | Partly: the RC extraction prompt template is the same pattern |
| Confirm | Open the existing outcome modal pre-filled; the associate taps Save | Yes: the outcome modal and validation exist |
| Keep | Upload the audio as a File on the Collections Visit, with the transcript in Remarks | Yes: `uploadFile()` already attaches receipt photos |

## Open questions for Hero FinCorp

1. Which languages, and how much code-mixing (Hindi + English) is normal in the field?
2. Consent: does recording need the customer's consent as well as the associate's?
3. Retention: how long can audio be kept, and where (Salesforce Files or an archive)?
4. Is there an approved speech provider already (for example the vendor used for collection calls)?

## Suggested next step

A two-week pilot with 3–5 associates on one product. Measure how often the pre-filled form is accepted without edits, and the time saved per visit.
