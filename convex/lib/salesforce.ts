// Salesforce REST client: JWT Bearer Flow (RS256 via WebCrypto) + the handful
// of REST calls this app needs. No password is ever used.
//
// Tokens are minted per Salesforce username. The integration user reads and
// polls; when SF_ACT_AS_APPROVER / SF_ACT_AS_AGENT are on, the decision or
// write is made *as the person in Slack*, so Salesforce's own audit trail and
// sharing rules apply. That requires the Connected App to be set to "Admin
// approved users are pre-authorized" with those users' profile/permission set
// assigned (docs/INSTALL.md).

const enc = new TextEncoder();

function b64url(input: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof input === "string" ? enc.encode(input) : new Uint8Array(input as ArrayBuffer);
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = bytes[i] << 16;
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + "==";
  } else if (rem === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + "=";
  }
  return out;
}

function pemToPkcs8(pem: string): ArrayBuffer {
  if (pem.includes("BEGIN RSA PRIVATE KEY")) {
    throw new Error(
      "SF_PRIVATE_KEY is PKCS#1. Convert it once with: openssl pkcs8 -topk8 -nocrypt -in server.key -out server.pk8.key",
    );
  }
  const body = pem
    .replace(/-----BEGIN [^-]+-----/, "")
    .replace(/-----END [^-]+-----/, "")
    .replace(/\s+/g, "");
  const bin = atob(body);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

export async function buildJwtAssertion(args: {
  consumerKey: string;
  username: string;
  audience: string;
  privateKeyPem: string;
  nowSeconds?: number;
}): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8(args.privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const now = args.nowSeconds ?? Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iss: args.consumerKey, sub: args.username, aud: args.audience, exp: now + 180 }));
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(signature)}`;
}

export type SfToken = { accessToken: string; instanceUrl: string };

export class SalesforceAuthError extends Error {
  constructor(
    public username: string,
    public code: string,
    description: string,
  ) {
    super(`Salesforce login for ${username} failed: ${code} — ${description}`);
  }
}

export async function requestToken(args: {
  loginUrl: string;
  consumerKey: string;
  username: string;
  audience: string;
  privateKeyPem: string;
}): Promise<SfToken> {
  const assertion = await buildJwtAssertion(args);
  const res = await fetch(`${args.loginUrl}/services/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
  });
  const data = (await res.json()) as any;
  if (!data.access_token) {
    throw new SalesforceAuthError(args.username, data.error ?? `http_${res.status}`, data.error_description ?? "");
  }
  return { accessToken: data.access_token, instanceUrl: data.instance_url };
}

export class SalesforceApiError extends Error {
  constructor(
    public status: number,
    public method: string,
    public path: string,
    public body: unknown,
  ) {
    const first = Array.isArray(body) ? body[0] : body;
    const msg = (first as any)?.message ?? (first as any)?.error_description ?? JSON.stringify(body).slice(0, 300);
    const code = (first as any)?.errorCode ?? (first as any)?.error ?? "";
    super(`Salesforce ${method} ${path} → ${status}${code ? ` ${code}` : ""}: ${msg}`);
  }
  get errorCode(): string {
    const first = Array.isArray(this.body) ? this.body[0] : this.body;
    return (first as any)?.errorCode ?? "";
  }
}

export class SalesforceClient {
  constructor(
    private token: SfToken,
    private apiVersion: string,
  ) {}

  get instanceUrl() {
    return this.token.instanceUrl;
  }

  recordUrl(id: string) {
    return `${this.token.instanceUrl}/lightning/r/${id}/view`;
  }

  async request<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const url = path.startsWith("/services/") ? `${this.token.instanceUrl}${path}` : `${this.token.instanceUrl}/services/data/${this.apiVersion}${path}`;
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${this.token.accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    if (res.status >= 400) throw new SalesforceApiError(res.status, method, path, data);
    return data as T;
  }

  /** Runs a SOQL query and follows nextRecordsUrl up to maxRecords. */
  async query<T = any>(soql: string, maxRecords = 2000): Promise<T[]> {
    const out: T[] = [];
    let page = await this.request<any>("GET", `/query?q=${encodeURIComponent(soql)}`);
    out.push(...page.records);
    while (!page.done && page.nextRecordsUrl && out.length < maxRecords) {
      page = await this.request<any>("GET", page.nextRecordsUrl);
      out.push(...page.records);
    }
    return out.slice(0, maxRecords);
  }

  create(object: string, fields: Record<string, unknown>) {
    return this.request<{ id: string; success: boolean }>("POST", `/sobjects/${object}/`, fields);
  }

  describe(object: string) {
    return this.request<any>("GET", `/sobjects/${object}/describe`);
  }

  limits() {
    return this.request<any>("GET", "/limits");
  }

  approvalAction(workitemId: string, action: "Approve" | "Reject", comments: string) {
    return this.request<any[]>("POST", "/process/approvals/", {
      requests: [{ actionType: action, contextId: workitemId, comments }],
    });
  }

  uploadFile(args: { title: string; fileName: string; base64: string; linkTo?: string }) {
    return this.create("ContentVersion", {
      Title: args.title,
      PathOnClient: args.fileName,
      VersionData: args.base64,
      ...(args.linkTo ? { FirstPublishLocationId: args.linkTo } : {}),
    });
  }
}

/** Quote a value for SOQL string literals. */
export function soqlString(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

export const SF_ID = /^[a-zA-Z0-9]{15}([a-zA-Z0-9]{3})?$/;

/** Read a dotted path (e.g. "What.Name") from a SOQL record. */
export function readPath(record: any, path: string): unknown {
  let cur = record;
  for (const part of path.split(".")) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[part];
  }
  return cur;
}
