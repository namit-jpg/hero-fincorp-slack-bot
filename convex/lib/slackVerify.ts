// Slack request signing (v0). https://api.slack.com/authentication/verifying-requests-from-slack

const encoder = new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function computeSlackSignature(secret: string, timestamp: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(`v0:${timestamp}:${body}`));
  return `v0=${toHex(sig)}`;
}

export type VerifyResult = { ok: true } | { ok: false; reason: string };

export async function verifySlackRequest(args: {
  signingSecret: string | undefined;
  timestamp: string | null;
  signature: string | null;
  body: string;
  nowMs?: number;
  toleranceSeconds?: number;
}): Promise<VerifyResult> {
  const { signingSecret, timestamp, signature, body } = args;
  if (!signingSecret) return { ok: false, reason: "signing secret not configured" };
  if (!timestamp || !signature) return { ok: false, reason: "missing signature headers" };
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: "bad timestamp" };
  const now = Math.floor((args.nowMs ?? Date.now()) / 1000);
  if (Math.abs(now - ts) > (args.toleranceSeconds ?? 300)) return { ok: false, reason: "stale timestamp" };
  const expected = await computeSlackSignature(signingSecret, timestamp, body);
  return timingSafeEqual(expected, signature) ? { ok: true } : { ok: false, reason: "signature mismatch" };
}
