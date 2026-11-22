// RFC 4180-ish CSV parsing for the allocation upload, plus header mapping.

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
      continue;
    }
    if (c === '"') inQuotes = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((f) => f.trim() !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== "")) rows.push(row);
  return rows;
}

export type AllocationRow = {
  agentEmail?: string;
  agentSlackId?: string;
  recordId?: string;
  loanNumber: string;
  customerName: string;
  product?: string;
  dpd?: number;
  bucket?: string;
  overdueAmount?: number;
  emiAmount?: number;
  address?: string;
  phone?: string;
};

const HEADER_ALIASES: Record<keyof AllocationRow, string[]> = {
  agentEmail: ["agent_email", "agent email", "email", "agent"],
  agentSlackId: ["agent_slack_id", "slack_id", "slack id"],
  recordId: ["sf_record_id", "salesforce_id", "record_id", "salesforce record id"],
  loanNumber: ["loan_number", "loan number", "loan_no", "loan no", "agreement_no", "agreement number", "lan"],
  customerName: ["customer_name", "customer name", "borrower", "customer"],
  product: ["product"],
  dpd: ["dpd", "days_past_due"],
  bucket: ["bucket"],
  overdueAmount: ["overdue_amount", "overdue", "amount_overdue", "total_overdue"],
  emiAmount: ["emi_amount", "emi"],
  address: ["address", "locality", "area"],
  phone: ["phone", "mobile", "phone_number"],
};

export function mapAllocationCsv(text: string): { rows: AllocationRow[]; errors: string[] } {
  const table = parseCsv(text);
  const errors: string[] = [];
  if (table.length < 2) return { rows: [], errors: ["The file has no data rows."] };
  // "Overdue Amount", "overdue-amount" and "overdue_amount" are the same column.
  const norm = (h: string) => h.trim().toLowerCase().replace(/[\s\-.]+/g, "_");
  const header = table[0].map(norm);
  const col: Partial<Record<keyof AllocationRow, number>> = {};
  for (const [key, aliases] of Object.entries(HEADER_ALIASES) as [keyof AllocationRow, string[]][]) {
    const idx = header.findIndex((h) => aliases.map(norm).includes(h));
    if (idx >= 0) col[key] = idx;
  }
  if (col.loanNumber === undefined) errors.push("Missing a loan_number column.");
  if (col.customerName === undefined) errors.push("Missing a customer_name column.");
  if (col.agentEmail === undefined && col.agentSlackId === undefined) errors.push("Missing an agent_email (or agent_slack_id) column.");
  if (errors.length) return { rows: [], errors };

  const num = (v: string | undefined) => {
    if (v === undefined || v.trim() === "") return undefined;
    const n = Number(v.replace(/[₹,\s]/g, ""));
    return Number.isFinite(n) ? n : undefined;
  };
  const rows: AllocationRow[] = [];
  table.slice(1).forEach((r, i) => {
    const get = (k: keyof AllocationRow) => (col[k] === undefined ? undefined : (r[col[k]!] ?? "").trim() || undefined);
    const loanNumber = get("loanNumber");
    const customerName = get("customerName");
    const agentEmail = get("agentEmail")?.toLowerCase();
    const agentSlackId = get("agentSlackId");
    if (!loanNumber || !customerName || (!agentEmail && !agentSlackId)) {
      errors.push(`Row ${i + 2}: loan number, customer name and agent are required — skipped.`);
      return;
    }
    rows.push({
      agentEmail,
      agentSlackId,
      recordId: get("recordId"),
      loanNumber,
      customerName,
      product: get("product"),
      dpd: num(get("dpd") as string | undefined),
      bucket: get("bucket"),
      overdueAmount: num(get("overdueAmount") as string | undefined),
      emiAmount: num(get("emiAmount") as string | undefined),
      address: get("address"),
      phone: get("phone"),
    });
  });
  return { rows, errors };
}
