// Block Kit for production support. Pure functions.

import type { Doc } from "../_generated/dataModel";
import { esc } from "../lib/slackApi";
import { formatDate, formatDateTime } from "../lib/time";

export const S = {
  solved: "ps_solved",
  escalate: "ps_escalate",
  own: "ps_own",
  resolveOpen: "ps_resolve_open",
  resolveSubmit: "ps_resolve_submit",
} as const;

const txt = (text: string) => ({ type: "plain_text" as const, text, emoji: true });
const md = (text: string) => ({ type: "mrkdwn" as const, text });
const quote = (s: string, n = 600) => `>${esc(s).slice(0, n).replace(/\n/g, "\n>")}`;
export const ticketRef = (n: number) => `PS-${n}`;

/** Reply in the partner's thread: a likely fix from the knowledge base. */
export function suggestionBlocks(t: Doc<"supportTickets">, a: Doc<"kbArticles">): any[] {
  return [
    { type: "section", text: md(`🔎 *This looks like a known issue:* ${esc(a.title)}\nHere is what fixed it before${a.timesUsed ? ` (${a.timesUsed} time${a.timesUsed === 1 ? "" : "s"})` : ""}:`) },
    { type: "section", text: md(quote(a.fix, 1500)) },
    {
      type: "actions",
      elements: [
        { type: "button", style: "primary", text: txt("✅ That fixed it"), action_id: S.solved, value: t._id },
        { type: "button", text: txt("🙋 Still need help"), action_id: S.escalate, value: t._id },
      ],
    },
    { type: "context", elements: [md(`${ticketRef(t.number)} · ${esc(t.lob)} · answered from the production support knowledge base`)] },
  ];
}

export function raisedBlocks(t: Doc<"supportTickets">, why: "no_match" | "asked"): any[] {
  return [
    {
      type: "section",
      text: md(
        `🎫 *Raised as ${ticketRef(t.number)}* with the production support team${why === "no_match" ? " — this isn't in the knowledge base yet" : ""}.${t.caseUrl ? ` <${t.caseUrl}|Case in Salesforce>` : ""}\nYou'll get the fix right here in this thread.`,
      ),
    },
  ];
}

/** The card in the support team's channel. */
export function teamCardBlocks(t: Doc<"supportTickets">, opts: { permalink?: string; offsetMinutes: number; state?: string }): any[] {
  const head = `🎫 *${ticketRef(t.number)}* · ${esc(t.lob)} · reported by <@${t.reporterSlackId}> · ${formatDateTime(t.createdAt, opts.offsetMinutes)}`;
  const blocks: any[] = [
    { type: "section", text: md(head) },
    { type: "section", text: md(quote(t.text, 1500)) },
  ];
  const facts = [
    t.fileIds.length ? `📎 ${t.fileIds.length} screenshot${t.fileIds.length === 1 ? "" : "s"}${t.caseUrl ? " (also on the Case)" : ""}` : "",
    t.caseUrl ? `<${t.caseUrl}|Case in Salesforce>` : "",
    opts.permalink ? `<${opts.permalink}|Open the partner's thread>` : "",
  ].filter(Boolean);
  if (facts.length) blocks.push({ type: "context", elements: [md(facts.join("  ·  "))] });
  if (opts.state) {
    blocks.push({ type: "divider" }, { type: "section", text: md(opts.state) });
  }
  if (t.status !== "resolved") {
    blocks.push({
      type: "actions",
      elements: [
        ...(t.ownerSlackId ? [] : [{ type: "button", text: txt("👷 Take ownership"), action_id: S.own, value: t._id }]),
        { type: "button", style: "primary", text: txt("✅ Resolve"), action_id: S.resolveOpen, value: t._id },
      ],
    });
  }
  return blocks;
}

export function resolveModal(t: Doc<"supportTickets">): any {
  return {
    type: "modal",
    callback_id: S.resolveSubmit,
    private_metadata: JSON.stringify({ ticketId: t._id }),
    title: txt(`Resolve ${ticketRef(t.number)}`),
    submit: txt("Resolve"),
    close: txt("Cancel"),
    blocks: [
      { type: "section", text: md(`*Issue*\n${quote(t.text, 500)}`) },
      { type: "input", block_id: "cause", label: txt("What was the cause?"), element: { type: "plain_text_input", action_id: "v", max_length: 500 } },
      {
        type: "input",
        block_id: "fix",
        label: txt("How to fix it (sent to the partner)"),
        element: { type: "plain_text_input", action_id: "v", multiline: true, max_length: 2000 },
      },
      {
        type: "input",
        block_id: "kb",
        optional: true,
        label: txt("Knowledge base"),
        element: {
          type: "checkboxes",
          action_id: "v",
          options: [{ text: txt("Add this fix to the knowledge base, so the bot answers it next time"), value: "yes" }],
          initial_options: [{ text: txt("Add this fix to the knowledge base, so the bot answers it next time"), value: "yes" }],
        },
      },
    ],
  };
}

export function resolvedForPartner(t: Doc<"supportTickets">, by: string, fix: string, addedToKb: boolean): any[] {
  return [
    { type: "section", text: md(`✅ *${ticketRef(t.number)} resolved* by <@${by}>`) },
    { type: "section", text: md(quote(fix, 2000)) },
    ...(addedToKb ? [{ type: "context", elements: [md("📚 Added to the knowledge base — the next person who hits this gets the fix straight away.")] }] : []),
  ];
}

export function kbSolvedNote(t: Doc<"supportTickets">, a: Doc<"kbArticles">, offsetMinutes: number): any[] {
  return [
    {
      type: "context",
      elements: [md(`📚 *${ticketRef(t.number)}* (${esc(t.lob)}) solved by the knowledge base — “${esc(a.title)}” · reported by <@${t.reporterSlackId}> · ${formatDateTime(Date.now(), offsetMinutes)} · no ticket needed`)],
    },
  ];
}

export function kbLine(a: Doc<"kbArticles">): string {
  return `• *${esc(a.title)}* — used ${a.timesUsed}× · ${a.source === "ticket" ? `learned from ${ticketRef(a.ticketNumber ?? 0)}` : "starter article"} · ${formatDate(new Date(a.updatedAt).toISOString().slice(0, 10))}`;
}
