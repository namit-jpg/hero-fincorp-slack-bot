// Block Kit for credit deviation approvals. Pure functions, unit-tested.

import type { Doc } from "../_generated/dataModel";
import { esc } from "../lib/slackApi";
import { formatDate, formatDateTime } from "../lib/time";

export const A = {
  approveOpen: "apr_approve_open",
  rejectOpen: "apr_reject_open",
  openInSf: "apr_open_sf",
  decideSubmit: "apr_decide_submit",
  pollNow: "apr_poll_now",
} as const;

export type ApprovalDetail = {
  recordUrl?: string;
  fields: { label: string; value: string }[];
  justification?: string;
  history: { status: string; actor: string; comments?: string; at?: string }[];
  documents: { title: string; url: string; size?: number }[];
  stepLabel?: string;
};

const txt = (text: string) => ({ type: "plain_text" as const, text, emoji: true });
const md = (text: string) => ({ type: "mrkdwn" as const, text });

const STEP_ICON: Record<string, string> = { Approved: "✅", Rejected: "❌", Started: "📝", Removed: "↩️", Reassigned: "🔁", Pending: "🟡" };

export function approvalHeadline(a: Doc<"approvals">): string {
  return `${a.targetName} · ${a.targetType}`;
}

export function approvalBlocks(args: {
  title: string;
  approval: Doc<"approvals">;
  detail: ApprovalDetail;
  offsetMinutes: number;
  state?: { kind: "decided" | "closed" | "error" | "deciding"; text: string };
  showActions?: boolean;
}): any[] {
  const { approval: a, detail, state } = args;
  const name = detail.recordUrl ? `<${detail.recordUrl}|${esc(a.targetName)}>` : `*${esc(a.targetName)}*`;
  const blocks: any[] = [
    { type: "header", text: txt(args.title) },
    {
      type: "section",
      text: md(
        `${name}\n${esc(a.processName)}${detail.stepLabel ? ` · ${esc(detail.stepLabel)}` : ""}\nSubmitted by *${esc(a.submitterName ?? "—")}*${a.sfCreatedAt ? ` · waiting since ${formatDateTime(a.sfCreatedAt, args.offsetMinutes)}` : ""}`,
      ),
    },
  ];
  const fields = detail.fields.filter((f) => f.value !== "").slice(0, 10);
  if (fields.length) blocks.push({ type: "section", fields: fields.map((f) => md(`*${esc(f.label)}*\n${esc(f.value)}`)) });
  if (detail.justification) {
    blocks.push({ type: "section", text: md(`*Justification*\n>${esc(detail.justification).slice(0, 2500).replace(/\n/g, "\n>")}`) });
  }
  const prior = detail.history.filter((h) => h.status !== "Started" && h.status !== "Pending");
  if (prior.length) {
    blocks.push({
      type: "context",
      elements: [
        md(
          prior
            .slice(-5)
            .map((h) => `${STEP_ICON[h.status] ?? "•"} ${esc(h.status)} by ${esc(h.actor)}${h.at ? ` on ${formatDate(h.at)}` : ""}${h.comments ? ` — “${esc(h.comments).slice(0, 200)}”` : ""}`)
            .join("\n"),
        ),
      ],
    });
  }
  if (detail.documents.length) {
    blocks.push({
      type: "section",
      text: md(`*Documents*\n${detail.documents.slice(0, 8).map((d) => `📎 <${d.url}|${esc(d.title)}>`).join("\n")}`),
    });
  }
  if (state) {
    blocks.push({ type: "divider" }, { type: "section", text: md(state.text) });
  } else if (args.showActions !== false) {
    const elements: any[] = [
      { type: "button", style: "primary", text: txt("Approve"), action_id: A.approveOpen, value: a._id },
      { type: "button", style: "danger", text: txt("Reject"), action_id: A.rejectOpen, value: a._id },
    ];
    if (detail.recordUrl) elements.push({ type: "button", text: txt("Open in Salesforce"), action_id: A.openInSf, url: detail.recordUrl });
    blocks.push({ type: "actions", elements });
  }
  return blocks;
}

export function decisionModal(args: { approval: Doc<"approvals">; action: "Approve" | "Reject"; title: string }): any {
  const reject = args.action === "Reject";
  return {
    type: "modal",
    callback_id: A.decideSubmit,
    private_metadata: JSON.stringify({ approvalId: args.approval._id, action: args.action }),
    title: txt(reject ? "Reject request" : "Approve request"),
    submit: txt(reject ? "Reject" : "Approve"),
    close: txt("Cancel"),
    blocks: [
      { type: "section", text: md(`${reject ? "❌ Reject" : "✅ Approve"} *${esc(args.approval.targetName)}* (${esc(args.title.toLowerCase())}).\nYour decision and comment are recorded in Salesforce under your name.`) },
      {
        type: "input",
        block_id: "comment",
        optional: !reject,
        label: txt(reject ? "Reason for rejection" : "Comment (optional)"),
        element: { type: "plain_text_input", action_id: "v", multiline: true, max_length: 2000 },
      },
    ],
  };
}

export function pendingListBlocks(items: Doc<"approvals">[], title: string, offsetMinutes: number): any[] {
  const blocks: any[] = [{ type: "header", text: txt(`Pending ${title.toLowerCase()}s`) }];
  if (!items.length) {
    blocks.push({ type: "section", text: md("Nothing is waiting for you.") });
    return blocks;
  }
  for (const a of items.slice(0, 15)) {
    const detail = (a.detail ?? {}) as ApprovalDetail;
    const lead = detail.fields?.slice(0, 2).map((f) => `${f.label}: ${f.value}`).join(" · ");
    blocks.push({
      type: "section",
      text: md(
        `*${detail.recordUrl ? `<${detail.recordUrl}|${esc(a.targetName)}>` : esc(a.targetName)}* · ${esc(a.processName)}\n${lead ? `${esc(lead)}\n` : ""}From ${esc(a.submitterName ?? "—")}${a.sfCreatedAt ? ` · since ${formatDateTime(a.sfCreatedAt, offsetMinutes)}` : ""}${a.status === "error" ? `\n⚠️ Last attempt failed: ${esc(a.lastError ?? "")}` : ""}`,
      ),
    });
    blocks.push({
      type: "actions",
      elements: [
        { type: "button", style: "primary", text: txt("Approve"), action_id: A.approveOpen, value: a._id },
        { type: "button", style: "danger", text: txt("Reject"), action_id: A.rejectOpen, value: a._id },
      ],
    });
  }
  if (items.length > 15) blocks.push({ type: "context", elements: [md(`…and ${items.length - 15} more.`)] });
  return blocks;
}
