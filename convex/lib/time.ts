// Time helpers. Hero FinCorp runs on IST (UTC+05:30, no DST), so a fixed
// offset is exact and avoids relying on Intl time-zone data in the runtime.
// Every user-facing date is rendered as dd MMM yyyy (e.g. 14 Nov 2026).

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function localParts(epochMs: number, offsetMinutes: number) {
  const d = new Date(epochMs + offsetMinutes * 60_000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    weekday: d.getUTCDay(), // 0 = Sunday
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** ISO calendar date (yyyy-mm-dd) in local time — used as the "day key". */
export function dayKey(epochMs: number, offsetMinutes: number): string {
  const p = localParts(epochMs, offsetMinutes);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** dd MMM yyyy from an ISO date (yyyy-mm-dd) or a Salesforce datetime. */
export function formatDate(iso: string | undefined | null): string {
  if (!iso) return "";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return iso;
  return `${m[3]} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

/** dd MMM yyyy, HH:mm in local time from epoch ms. */
export function formatDateTime(epochMs: number, offsetMinutes: number): string {
  const p = localParts(epochMs, offsetMinutes);
  return `${pad(p.day)} ${MONTHS[p.month - 1]} ${p.year}, ${pad(p.hour)}:${pad(p.minute)}`;
}

/** Salesforce datetime (2026-09-25T06:13:48.000+0000) to epoch ms. */
export function parseSfDateTime(value: string | undefined | null): number | undefined {
  if (!value) return undefined;
  const normalised = value.replace(/\+0000$/, "Z").replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const t = Date.parse(normalised);
  return Number.isNaN(t) ? undefined : t;
}

/** Epoch ms of hh:mm local time on the given local day. */
export function localTimeOnDay(day: string, hhmm: string, offsetMinutes: number): number {
  const [y, mo, d] = day.split("-").map(Number);
  const [h, mi] = hhmm.split(":").map(Number);
  return Date.UTC(y, mo - 1, d, h, mi) - offsetMinutes * 60_000;
}

export function addDays(day: string, n: number): string {
  const [y, mo, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

export function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export function parseHhmm(value: string): string | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return `${pad(h)}:${pad(mi)}`;
}

export function inr(amount: number | undefined | null): string {
  if (amount === undefined || amount === null || Number.isNaN(amount)) return "—";
  const negative = amount < 0;
  const [whole, fraction] = Math.abs(amount).toFixed(2).split(".");
  // Indian grouping: last three digits, then pairs.
  const last3 = whole.slice(-3);
  const rest = whole.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  const grouped = rest ? `${rest},${last3}` : last3;
  const decimals = fraction === "00" ? "" : `.${fraction}`;
  return `${negative ? "-" : ""}₹${grouped}${decimals}`;
}
