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
  chatOpen: "apr_chat_open",
  chatSubmit: "apr_chat_submit",
  replyOpen: "apr_reply_open",
  replySubmit: "apr_reply_submit",
} as const;

const firstName = (name?: string) => (name ?? "associate").split(" ")[0];

/** "Chat with <associate>" — a private question to whoever submitted the request. */
export function chatButton(a: Doc<"approvals">): any | null {
  if (!a.submitterSfId) return null;
  return { type: "button", text: txt(`💬 Chat with ${firstName(a.submitterName)}`), action_id: A.chatOpen, value: a._id };
}

export function chatModal(a: Doc<"approvals">): any {
  return {
    type: "modal",
    callback_id: A.chatSubmit,
    private_metadata: JSON.stringify({ approvalId: a._id }),
    title: txt("Ask the associate"),
    submit: txt("Send"),
    close: txt("Cancel"),
    blocks: [
      {
        type: "section",
        text: md(`Your question goes privately to *${esc(a.submitterName ?? "the submitting associate")}*, who raised *${esc(a.targetName)}*. Only the two of you see the conversation, and it is saved on the record in Salesforce.`),
      },
      { type: "input", block_id: "q", label: txt("Your question"), element: { type: "plain_text_input", action_id: "v", multiline: true, max_length: 1500 } },
    ],
  };
}

export function replyModal(args: { approvalId: string; approverSlackId: string; question: string; targetName: string }): any {
  return {
    type: "modal",
    callback_id: A.replySubmit,
    private_metadata: JSON.stringify({ approvalId: args.approvalId, approverSlackId: args.approverSlackId }),
    title: txt("Reply"),
    submit: txt("Send reply"),
    close: txt("Cancel"),
    blocks: [
      { type: "section", text: md(`*Question about ${esc(args.targetName)}*\n>${esc(args.question).slice(0, 1500).replace(/\n/g, "\n>")}`) },
      { type: "input", block_id: "r", label: txt("Your reply"), element: { type: "plain_text_input", action_id: "v", multiline: true, max_length: 1500 } },
    ],
  };
}

/** The question as it reaches the associate. */
export function questionBlocks(args: { approval: Doc<"approvals">; detail: ApprovalDetail; fromSlackId: string; question: string; approverSlackId: string }): any[] {
  const { approval: a, detail } = args;
  const name = detail.recordUrl ? `<${detail.recordUrl}|${esc(a.targetName)}>` : `*${esc(a.targetName)}*`;
  const facts = detail.fields.filter((f) => f.value).slice(0, 4);
  return [
    { type: "section", text: md(`💬 *<@${args.fromSlackId}> has a question* about ${name} before deciding it.\n>${esc(args.question).slice(0, 1500).replace(/\n/g, "\n>")}`) },
    ...(facts.length ? [{ type: "section", fields: facts.map((f) => md(`*${esc(f.label)}*\n${esc(f.value)}`)) }] : []),
    {
      type: "actions",
      elements: [
        { type: "button", style: "primary", text: txt("Reply"), action_id: A.replyOpen, value: JSON.stringify({ approvalId: a._id, approverSlackId: args.approverSlackId }) },
        ...(detail.recordUrl ? [{ type: "button", text: txt("Open in Salesforce"), action_id: A.openInSf, url: detail.recordUrl }] : []),
      ],
    },
    { type: "context", elements: [md("Only you and the approver see this conversation. It is also saved on the record in Salesforce.")] },
  ];
}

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
    const chat = chatButton(a);
    if (chat) elements.push(chat);
    if (detail.recordUrl) elements.push({ type: "button", text: txt("Open in Salesforce"), action_id: A.openInSf, url: detail.recordUrl });
    blocks.push({ type: "actions", elements });
  }
  return blocks;
}

/**
 * The channel log for one approval event: who it is for, what is being asked,
 * why, and where it stands. Posted to the approvals log channel when a request
 * is routed and when it is decided.
 */
export function approvalLogBlocks(args: {
  kind: "routed" | "decided";
  approval: Doc<"approvals">;
  detail: ApprovalDetail;
  offsetMinutes: number;
  approverSlackIds?: string[];
  decision?: { action: "Approve" | "Reject"; bySlackId: string; comment?: string; movedOn?: boolean; finalStatus?: string; simulated?: boolean };
}): any[] {
  const { approval: a, detail, decision } = args;
  const name = detail.recordUrl ? `<${detail.recordUrl}|${esc(a.targetName)}>` : esc(a.targetName);
  let headline: string;
  if (args.kind === "routed") {
    const who = (args.approverSlackIds ?? []).map((x) => `<@${x}>`).join(", ") || "the approver";
    headline = `📨 *New request for review* · ${detail.stepLabel ? `${esc(detail.stepLabel)} · ` : ""}sent to ${who}`;
  } else {
    const approved = decision?.action === "Approve";
    const outcome = approved
      ? decision?.movedOn
        ? "✅ *Approved at this level* · moved to the next approver"
        : "✅ *Approved* · request fully approved"
      : "❌ *Rejected*";
    headline = `${outcome} · by <@${decision?.bySlackId}>${decision?.simulated ? " (simulated)" : ""}`;
  }
  const blocks: any[] = [{ type: "section", text: md(`${headline}\n*${name}*`) }];
  const fields = detail.fields.filter((f) => f.value !== "").slice(0, 8);
  const meta = [
    { label: "Submitted by", value: a.submitterName ?? "—" },
    ...(a.sfCreatedAt ? [{ label: "Submitted on", value: formatDateTime(a.sfCreatedAt, args.offsetMinutes) }] : []),
  ];
  const all = [...fields, ...meta].slice(0, 10);
  if (all.length) blocks.push({ type: "section", fields: all.map((f) => md(`*${esc(f.label)}*\n${esc(f.value)}`)) });
  if (args.kind === "routed" && detail.justification) {
    blocks.push({ type: "section", text: md(`*Why the officer is asking*\n>${esc(detail.justification).slice(0, 600).replace(/\n/g, "\n>")}`) });
  }
  if (args.kind === "decided" && decision?.comment) {
    blocks.push({ type: "section", text: md(`*Approver’s comment*\n>${esc(decision.comment).slice(0, 600).replace(/\n/g, "\n>")}`) });
  }
  const foot: string[] = [];
  if (detail.documents.length) foot.push(`📎 ${detail.documents.length} document${detail.documents.length === 1 ? "" : "s"}: ${detail.documents.slice(0, 4).map((d) => esc(d.title)).join(", ")}`);
  foot.push(`${esc(a.processName)} · recorded in Salesforce`);
  blocks.push({ type: "context", elements: [md(foot.join("  ·  "))] });
  blocks.push({ type: "divider" });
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
        ...(chatButton(a) ? [chatButton(a)] : []),
      ],
    });
  }
  if (items.length > 15) blocks.push({ type: "context", elements: [md(`…and ${items.length - 15} more.`)] });
  return blocks;
}
