// Block Kit for the field collections journey. Pure functions, unit-tested.

import type { Doc } from "../_generated/dataModel";
import type { Config, Outcome } from "../lib/config";
import { esc } from "../lib/slackApi";
import { formatDate, formatDateTime, inr } from "../lib/time";
import type { AgentSummary } from "./model";

export const A = {
  startDay: "col_start_day",
  logOpen: "col_log_open",
  outcomePick: "col_outcome_pick",
  logSubmit: "col_log_submit",
  escalationOwn: "col_esc_own",
  uploadOpen: "col_upload_open",
  uploadSubmit: "col_upload_submit",
  syncNow: "col_sync_now",
  refreshCard: "col_refresh_card",
} as const;

export const OUTCOME_LABEL: Record<Outcome, string> = {
  PAID: "Payment collected",
  PTP: "Promised to pay",
  REFUSED: "Refused to pay",
  NOT_AVAILABLE: "Customer not available",
};
export const OUTCOME_EMOJI: Record<Outcome, string> = { PAID: "✅", PTP: "🤝", REFUSED: "⛔", NOT_AVAILABLE: "🚪" };

const MAX_VISITS_PER_MESSAGE = 20;

const txt = (text: string) => ({ type: "plain_text" as const, text, emoji: true });
const md = (text: string) => ({ type: "mrkdwn" as const, text });

export function visitLine(visit: Doc<"visits">): string {
  const facts = [visit.product, visit.bucket, visit.dpd !== undefined ? `${visit.dpd} DPD` : undefined, visit.overdueAmount !== undefined ? `Overdue ${inr(visit.overdueAmount)}` : undefined]
    .filter(Boolean)
    .join(" · ");
  const where = visit.address ? `\n📍 ${esc(visit.address)}` : "";
  return `*${esc(visit.customerName)}* · \`${esc(visit.loanNumber)}\`${facts ? `\n${esc(facts)}` : ""}${where}`;
}

export function outcomeSummary(visit: Doc<"visits">): string {
  if (!visit.outcome) return "";
  const d = visit.outcomeDetails ?? {};
  const parts: string[] = [`${OUTCOME_EMOJI[visit.outcome]} ${OUTCOME_LABEL[visit.outcome]}`];
  if (visit.outcome === "PAID") parts.push(`${inr(d.amount)}${d.mode ? ` by ${d.mode}` : ""}`);
  if (visit.outcome === "PTP") parts.push(`${inr(d.amount)} by ${formatDate(d.ptpDate)}`);
  if (visit.outcome === "REFUSED" && d.reason) parts.push(d.reason);
  if (visit.outcome === "NOT_AVAILABLE" && d.revisitDate) parts.push(`revisit ${formatDate(d.revisitDate)}`);
  return parts.join(" — ");
}

function progressLine(s: AgentSummary): string {
  const bits = [`*${s.assigned}* assigned`, `*${s.logged}* logged`, `*${s.pending}* pending`];
  if (s.collected) bits.push(`collected *${inr(s.collected)}*`);
  if (s.promised) bits.push(`promised *${inr(s.promised)}*`);
  return bits.join(" · ");
}

/** The agent's day: progress plus one row per visit. Used in DM and App Home. */
export function dayBlocks(args: {
  cfg: Config;
  dayKey: string;
  visits: Doc<"visits">[];
  summary: AgentSummary;
  started: boolean;
  forHome?: boolean;
}): any[] {
  const { cfg, dayKey, visits, summary, started } = args;
  const blocks: any[] = [
    { type: "header", text: txt(`Your visits · ${formatDate(dayKey)}`) },
    { type: "context", elements: [md(progressLine(summary))] },
  ];
  if (visits.length === 0) {
    blocks.push({ type: "section", text: md("No visits are allocated to you today.") });
    return blocks;
  }
  if (!started) {
    blocks.push({
      type: "actions",
      elements: [{ type: "button", style: "primary", text: txt("Start my day"), action_id: A.startDay, value: dayKey }],
    });
  }
  const order: Record<string, number> = { failed: 0, pending: 1, saving: 2, logged: 3 };
  const sorted = [...visits].sort((a, b) => order[a.status] - order[b.status] || (b.dpd ?? 0) - (a.dpd ?? 0));
  for (const visit of sorted.slice(0, MAX_VISITS_PER_MESSAGE)) {
    if (visit.status === "logged") {
      blocks.push({ type: "section", text: md(`${visitLine(visit)}\n${outcomeSummary(visit)}`) });
    } else if (visit.status === "saving") {
      blocks.push({ type: "section", text: md(`${visitLine(visit)}\n⏳ Saving to Salesforce…`) });
    } else {
      blocks.push({
        type: "section",
        text: md(visit.status === "failed" ? `${visitLine(visit)}\n⚠️ Not saved — ${esc(visit.lastError ?? "error")}` : visitLine(visit)),
        accessory: {
          type: "button",
          text: txt(visit.status === "failed" ? "Retry" : "Log outcome"),
          action_id: A.logOpen,
          value: visit._id,
          ...(visit.status === "failed" ? {} : { style: "primary" }),
        },
      });
    }
  }
  if (sorted.length > MAX_VISITS_PER_MESSAGE) {
    blocks.push({
      type: "context",
      elements: [md(`Showing ${MAX_VISITS_PER_MESSAGE} of ${sorted.length}. Open the *Home* tab of ${esc(cfg.appName)} for the full list.`)],
    });
  }
  if (!args.forHome) {
    blocks.push({ type: "context", elements: [md("Outcomes are saved to Salesforce. Chat in this DM is not recorded.")] });
  }
  return blocks;
}

export function dayCardText(summary: AgentSummary, dayKey: string): string {
  return `Your visits for ${formatDate(dayKey)}: ${summary.assigned} assigned, ${summary.pending} pending.`;
}

// ---------- The outcome modal ----------

export type OutcomeForm = {
  outcome?: Outcome;
  amount?: number;
  mode?: string;
  receiptNo?: string;
  ptpDate?: string;
  reason?: string;
  revisitDate?: string;
  remarks?: string;
  fileIds?: string[];
};

const option = (value: string, label: string) => ({ text: txt(label), value });

export function outcomeModal(cfg: Config, visit: Doc<"visits">, selected?: Outcome, todayKey?: string): any {
  const blocks: any[] = [
    { type: "section", text: md(visitLine(visit)) },
    { type: "divider" },
    {
      type: "input",
      block_id: "outcome",
      dispatch_action: true,
      label: txt("Outcome"),
      element: {
        type: "radio_buttons",
        action_id: A.outcomePick,
        options: (Object.keys(OUTCOME_LABEL) as Outcome[]).map((o) => option(o, `${OUTCOME_EMOJI[o]} ${OUTCOME_LABEL[o]}`)),
        ...(selected ? { initial_option: option(selected, `${OUTCOME_EMOJI[selected]} ${OUTCOME_LABEL[selected]}`) } : {}),
      },
    },
  ];
  const modes = { type: "static_select", action_id: "v", placeholder: txt("Choose"), options: cfg.collections.paymentModes.map((m) => option(m, m)) };
  const amount = (label: string, initial?: number) => ({
    type: "input",
    block_id: "amount",
    label: txt(label),
    element: {
      type: "number_input",
      action_id: "v",
      is_decimal_allowed: true,
      min_value: "1",
      ...(initial ? { initial_value: String(initial) } : {}),
    },
  });
  const remarks = (optional: boolean, label = "Remarks") => ({
    type: "input",
    block_id: "remarks",
    optional,
    label: txt(label),
    element: { type: "plain_text_input", action_id: "v", multiline: true, max_length: 1000 },
  });
  const file = !cfg.collections.fileUploads
    ? { type: "context", elements: [md("Photo upload is not enabled for this workspace.")] }
    : {
    type: "input",
    block_id: "file",
    optional: true,
    label: txt(selected === "PAID" ? "Receipt photo" : "Photo / proof"),
    element: { type: "file_input", action_id: "v", filetypes: ["jpg", "jpeg", "png", "heic", "pdf"], max_files: 1 },
  };
  const date = (blockId: string, label: string) => ({
    type: "input",
    block_id: blockId,
    label: txt(label),
    element: { type: "datepicker", action_id: "v", ...(todayKey ? { initial_date: todayKey } : {}) },
  });

  if (selected === "PAID") {
    blocks.push(amount("Amount collected (₹)", visit.overdueAmount), { type: "input", block_id: "mode", label: txt("Payment mode"), element: modes });
    blocks.push({ type: "input", block_id: "receipt_no", optional: true, label: txt("Receipt number"), element: { type: "plain_text_input", action_id: "v", max_length: 80 } });
    blocks.push(file, remarks(true));
  } else if (selected === "PTP") {
    blocks.push(amount("Promised amount (₹)", visit.overdueAmount), date("ptp_date", "Promised date"));
    blocks.push({ type: "input", block_id: "mode", optional: true, label: txt("Expected payment mode"), element: modes });
    blocks.push(remarks(true), file);
  } else if (selected === "REFUSED") {
    blocks.push({
      type: "input",
      block_id: "reason",
      label: txt("Reason"),
      element: { type: "static_select", action_id: "v", placeholder: txt("Choose"), options: cfg.collections.refusalReasons.map((r) => option(r, r)) },
    });
    blocks.push(remarks(false, "What did the customer say?"), file);
  } else if (selected === "NOT_AVAILABLE") {
    blocks.push(date("revisit_date", "Revisit on"), remarks(true), file);
  } else {
    blocks.push({ type: "context", elements: [md("Pick an outcome to continue.")] });
  }

  return {
    type: "modal",
    callback_id: A.logSubmit,
    private_metadata: JSON.stringify({ visitId: visit._id }),
    title: txt("Log visit outcome"),
    ...(selected ? { submit: txt("Save to Salesforce") } : {}),
    close: txt("Cancel"),
    blocks,
  };
}

/** Reads the submitted modal state into a typed form. */
export function readOutcomeForm(values: any): OutcomeForm {
  const val = (block: string) => values?.[block]?.v;
  const outcome = values?.outcome?.[A.outcomePick]?.selected_option?.value as Outcome | undefined;
  const amountRaw = val("amount")?.value;
  return {
    outcome,
    amount: amountRaw !== undefined && amountRaw !== null && amountRaw !== "" ? Number(amountRaw) : undefined,
    mode: val("mode")?.selected_option?.value,
    receiptNo: val("receipt_no")?.value || undefined,
    ptpDate: val("ptp_date")?.selected_date || undefined,
    reason: val("reason")?.selected_option?.value,
    revisitDate: val("revisit_date")?.selected_date || undefined,
    remarks: val("remarks")?.value || undefined,
    fileIds: (val("file")?.files ?? []).map((f: any) => f.id).filter(Boolean),
  };
}

/** Server-side validation. Returns Slack's {block_id: message} error map. */
export function validateOutcomeForm(form: OutcomeForm, todayKey: string, maxPtpDays = 30): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!form.outcome) {
    errors.outcome = "Choose an outcome.";
    return errors;
  }
  if (form.outcome === "PAID" || form.outcome === "PTP") {
    if (!form.amount || !(form.amount > 0)) errors.amount = "Enter an amount greater than zero.";
    else if (form.amount > 1e9) errors.amount = "That amount looks wrong.";
  }
  if (form.outcome === "PAID" && !form.mode) errors.mode = "Choose how the customer paid.";
  if (form.outcome === "PTP") {
    if (!form.ptpDate) errors.ptp_date = "Choose the promised date.";
    else if (form.ptpDate < todayKey) errors.ptp_date = "The promised date cannot be in the past.";
    else {
      const days = (Date.parse(form.ptpDate) - Date.parse(todayKey)) / 86_400_000;
      if (days > maxPtpDays) errors.ptp_date = `A promise more than ${maxPtpDays} days out needs manager approval — choose an earlier date.`;
    }
  }
  if (form.outcome === "REFUSED") {
    if (!form.reason) errors.reason = "Choose a reason.";
    if (!form.remarks || form.remarks.trim().length < 5) errors.remarks = "Describe what the customer said.";
  }
  if (form.outcome === "NOT_AVAILABLE") {
    if (!form.revisitDate) errors.revisit_date = "Choose a revisit date.";
    else if (form.revisitDate < todayKey) errors.revisit_date = "The revisit date cannot be in the past.";
  }
  return errors;
}

export function progressView(title: string, message: string): any {
  return { type: "modal", title: txt(title), close: txt("Close"), blocks: [{ type: "section", text: md(message) }] };
}

export function savedView(visit: Doc<"visits">, links: string[], warnings: string[]): any {
  const blocks: any[] = [{ type: "section", text: md(`*Saved.* ${outcomeSummary(visit)}\n${visitLine(visit)}`) }];
  if (links.length) blocks.push({ type: "context", elements: [md(links.join(" · "))] });
  for (const w of warnings) blocks.push({ type: "context", elements: [md(`⚠️ ${w}`)] });
  return { type: "modal", title: txt("Outcome saved"), close: txt("Done"), blocks };
}

// ---------- Escalation to collections ops / legal ----------

export function escalationBlocks(args: {
  visit: Doc<"visits">;
  agentSlackId: string;
  caseLink?: string;
  recordLink?: string;
  ownerSlackId?: string;
  offsetMinutes: number;
}): any[] {
  const { visit } = args;
  const d = visit.outcomeDetails ?? {};
  const blocks: any[] = [
    { type: "header", text: txt("⛔ Customer refused to pay") },
    { type: "section", text: md(visitLine(visit)) },
    {
      type: "section",
      fields: [
        md(`*Agent*\n<@${args.agentSlackId}>`),
        md(`*Reason*\n${esc(d.reason ?? "—")}`),
        md(`*Logged*\n${visit.loggedAt ? formatDateTime(visit.loggedAt, args.offsetMinutes) : "—"}`),
        md(`*Salesforce*\n${[args.caseLink, args.recordLink].filter(Boolean).join(" · ") || "—"}`),
      ],
    },
    { type: "section", text: md(`*What the customer said*\n>${esc(d.remarks ?? "").replace(/\n/g, "\n>")}`) },
  ];
  if (args.ownerSlackId) {
    blocks.push({ type: "context", elements: [md(`👤 Owned by <@${args.ownerSlackId}>`)] });
  } else {
    blocks.push({
      type: "actions",
      elements: [{ type: "button", style: "primary", text: txt("Take ownership"), action_id: A.escalationOwn, value: visit._id }],
    });
  }
  return blocks;
}

// ---------- Manager view ----------

export function teamBlocks(dayKey: string, rows: AgentSummary[], offsetMinutes: number): any[] {
  const blocks: any[] = [{ type: "header", text: txt(`Team today · ${formatDate(dayKey)}`) }];
  if (!rows.length) {
    blocks.push({ type: "section", text: md("No visits allocated to your team today.") });
    return blocks;
  }
  const totals = rows.reduce(
    (t, r) => ({ assigned: t.assigned + r.assigned, logged: t.logged + r.logged, collected: t.collected + r.collected, refused: t.refused + r.refused }),
    { assigned: 0, logged: 0, collected: 0, refused: 0 },
  );
  blocks.push({
    type: "context",
    elements: [md(`*${rows.length}* agents · *${totals.logged}/${totals.assigned}* visits logged · collected *${inr(totals.collected)}* · *${totals.refused}* refusals`)],
  });
  for (const r of rows.slice(0, 25)) {
    const status = !r.startedAt && r.logged === 0 ? "⚪ not started" : r.pending === 0 ? "✅ done" : "🟡 in progress";
    const last = r.lastActivity ? `last activity ${formatDateTime(r.lastActivity, offsetMinutes).split(", ")[1]}` : "no activity yet";
    blocks.push({
      type: "section",
      text: md(`<@${r.agentSlackId}> — ${status}\n${r.logged}/${r.assigned} logged · ${inr(r.collected)} collected · ${r.refused} refused · ${last}`),
    });
  }
  return blocks;
}

export function uploadModal(todayKey: string): any {
  return {
    type: "modal",
    callback_id: A.uploadSubmit,
    title: txt("Upload allocation"),
    submit: txt("Upload"),
    close: txt("Cancel"),
    blocks: [
      {
        type: "section",
        text: md(
          "CSV with columns `agent_email`, `loan_number`, `customer_name` and optionally `sf_record_id`, `product`, `dpd`, `bucket`, `overdue_amount`, `emi_amount`, `address`, `phone`.\nRe-uploading for the same date replaces the visits not yet logged.",
        ),
      },
      { type: "input", block_id: "date", label: txt("Allocation date"), element: { type: "datepicker", action_id: "v", initial_date: todayKey } },
      { type: "input", block_id: "file", label: txt("CSV file"), element: { type: "file_input", action_id: "v", filetypes: ["csv"], max_files: 1 } },
      {
        type: "input",
        block_id: "notify",
        optional: true,
        label: txt("Notify agents"),
        element: {
          type: "checkboxes",
          action_id: "v",
          options: [option("yes", "Send each agent their visit list now")],
          initial_options: [option("yes", "Send each agent their visit list now")],
        },
      },
    ],
  };
}
