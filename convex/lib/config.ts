// Single place where environment variables are read and validated.
//
// The same code runs in every Convex deployment. What makes a deployment
// "WarpDrive test workspace" or "Hero FinCorp production" is only its
// environment variables — set with `npx convex env set` (see docs/INSTALL.md).
// Nothing workspace-specific lives in code.

import { parseHhmm } from "./time";

export type Outcome = "PAID" | "PTP" | "REFUSED" | "NOT_AVAILABLE";
export const OUTCOMES: Outcome[] = ["PAID", "PTP", "REFUSED", "NOT_AVAILABLE"];

export type SfWriteRecipe = {
  object: string;
  fields: Record<string, string>;
  /** Attach the agent's receipt/photo to the record created by this step. */
  attachFile?: boolean;
};
export type OutcomeRecipes = Record<Outcome, SfWriteRecipe[]>;

export type AllocationField =
  | "agentSfUserId"
  | "agentEmail"
  | "recordId"
  | "loanNumber"
  | "customerName"
  | "product"
  | "dpd"
  | "bucket"
  | "overdueAmount"
  | "emiAmount"
  | "address"
  | "phone";

export type Config = {
  appName: string;
  demoMode: boolean;
  environmentLabel: string;
  utcOffsetMinutes: number;
  slack: {
    botToken?: string;
    signingSecret?: string;
    appId?: string;
    allowedTeamIds: string[];
    teamId?: string;
    adminIds: string[];
    managerIds: string[];
    escalationChannel?: string;
    approvalsLogChannel?: string;
    syncLogChannel?: string;
    /** Managers' channel: day starts and repeat misses are posted here (managers are also DMed if unset). */
    managerChannel?: string;
    /** Demo only: send "Chat with associate" questions to this Slack user instead of the submitter. */
    associateOverride?: string;
    slashCommand: string;
  };
  salesforce: {
    mode: "live" | "simulate" | "off";
    loginUrl: string;
    audience: string;
    consumerKey?: string;
    integrationUsername?: string;
    privateKey?: string;
    apiVersion: string;
    identityMatch: Array<"email" | "username" | "federationId">;
    usernameSuffix: string;
    webhookSecret?: string;
  };
  /** Production support: partner channels (channel ID -> line of business) and the support team's channel. */
  support: {
    channels: Record<string, string>;
    teamChannel?: string;
  };
  /** Agentforce agent reached through the Agent API from the bot's DM (on when id + consumerKey are set). */
  agent: {
    id?: string;
    consumerKey?: string;
    label: string;
  };
  approvals: {
    enabled: boolean;
    title: string;
    processNames: string[];
    displayFields: Record<string, string[]>;
    actAsApprover: boolean;
    fallbackToIntegrationUser: boolean;
    maxPerPoll: number;
    backfillDays: number;
  };
  collections: {
    enabled: boolean;
    source: "salesforce" | "upload";
    allocationSoql?: string;
    allocationFields: Partial<Record<AllocationField, string>>;
    recipes: OutcomeRecipes;
    actAsAgent: boolean;
    paymentModes: string[];
    refusalReasons: string[];
    workDays: number[];
    dayStart: string;
    nudgeTimes: string[];
    reminderTime: string;
    maxFileBytes: number;
    fileUploads: boolean;
    autoCheckpoints: boolean;
    fastReminders: boolean;
  };
};

type Env = Record<string, string | undefined>;

const str = (env: Env, key: string): string | undefined => {
  const v = env[key];
  if (v === undefined) return undefined;
  const t = v.trim();
  return t === "" ? undefined : t;
};
const list = (env: Env, key: string, fallback: string[] = []): string[] => {
  const v = str(env, key);
  if (!v) return fallback;
  return v
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
};
const bool = (env: Env, key: string, fallback: boolean): boolean => {
  const v = str(env, key);
  if (!v) return fallback;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
};
const int = (env: Env, key: string, fallback: number): number => {
  const v = str(env, key);
  if (!v) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
function json<T>(env: Env, key: string, fallback: T, problems: string[]): T {
  const v = str(env, key);
  if (!v) return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    problems.push(`${key} is not valid JSON — using the built-in default`);
    return fallback;
  }
}

/** Accepts a PEM as-is, with literal "\n" escapes, or base64-encoded. */
export function normalisePem(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let v = raw.trim();
  if (!v.includes("-----BEGIN")) {
    try {
      v = atob(v.replace(/\s+/g, "")).trim();
    } catch {
      return undefined;
    }
  }
  return v.replace(/\\n/g, "\n");
}

// Standard objects only, so it works in any org on day one. Override with
// HFC_OUTCOME_RECIPES once the client's collections objects are confirmed.
export const DEFAULT_RECIPES: OutcomeRecipes = {
  PAID: [
    {
      object: "Task",
      attachFile: true,
      fields: {
        Subject: "Collection visit: payment collected ({amountDisplay}) — {loanNumber}",
        Status: "Completed",
        Priority: "Normal",
        ActivityDate: "{visitDate}",
        WhatId: "{recordId}",
        OwnerId: "{agentSfUserId}",
        Description: "{summary}",
      },
    },
  ],
  PTP: [
    {
      object: "Task",
      attachFile: true,
      fields: {
        Subject: "Promise to pay {amountDisplay} by {ptpDateDisplay} — {loanNumber}",
        Status: "Not Started",
        Priority: "High",
        ActivityDate: "{ptpDate}",
        WhatId: "{recordId}",
        OwnerId: "{agentSfUserId}",
        Description: "{summary}",
      },
    },
  ],
  REFUSED: [
    {
      object: "Task",
      attachFile: true,
      fields: {
        Subject: "Collection visit: customer refused to pay — {loanNumber}",
        Status: "Completed",
        Priority: "High",
        ActivityDate: "{visitDate}",
        WhatId: "{recordId}",
        OwnerId: "{agentSfUserId}",
        Description: "{summary}",
      },
    },
    {
      object: "Case",
      fields: {
        Subject: "Collections refusal — {loanNumber} ({customerName})",
        Priority: "High",
        Description: "{summary}",
      },
    },
  ],
  NOT_AVAILABLE: [
    {
      object: "Task",
      attachFile: true,
      fields: {
        Subject: "Collection visit: customer not available, revisit {revisitDateDisplay} — {loanNumber}",
        Status: "Completed",
        Priority: "Normal",
        ActivityDate: "{visitDate}",
        WhatId: "{recordId}",
        OwnerId: "{agentSfUserId}",
        Description: "{summary}",
      },
    },
  ],
};

export const DEFAULT_PAYMENT_MODES = ["Cash", "UPI", "Cheque", "NEFT/IMPS", "Demand draft"];
export const DEFAULT_REFUSAL_REASONS = [
  "Disputes the dues",
  "Financial hardship",
  "Wants to speak to the branch",
  "Vehicle/asset issue",
  "Abusive / hostile",
  "Other",
];

export function loadConfig(env: Env = process.env): { config: Config; problems: string[] } {
  const problems: string[] = [];

  const loginUrl = (str(env, "SF_LOGIN_URL") ?? "https://login.salesforce.com").replace(/\/+$/, "");
  const isSandboxLogin = /test\.salesforce\.com|\.sandbox\./i.test(loginUrl);
  const mode = (str(env, "SF_MODE") ?? "simulate").toLowerCase();
  if (!["live", "simulate", "off"].includes(mode)) problems.push(`SF_MODE must be live, simulate or off (got "${mode}")`);

  const offset = int(env, "HFC_UTC_OFFSET_MINUTES", 330);

  const nudgeTimes = list(env, "HFC_NUDGE_TIMES", ["11:00", "15:00", "18:00"])
    .map((t) => {
      const p = parseHhmm(t);
      if (!p) problems.push(`HFC_NUDGE_TIMES has an invalid time "${t}" (use HH:MM)`);
      return p;
    })
    .filter((t): t is string => !!t)
    .sort();
  const dayStart = parseHhmm(str(env, "HFC_DAY_START") ?? "09:00") ?? "09:00";
  const reminderTime = parseHhmm(str(env, "HFC_REMINDER_TIME") ?? "09:30") ?? "09:30";

  const recipesOverride = json<Partial<OutcomeRecipes>>(env, "HFC_OUTCOME_RECIPES", {}, problems);
  const recipes: OutcomeRecipes = { ...DEFAULT_RECIPES, ...recipesOverride };

  const allocationSoql = str(env, "HFC_ALLOCATION_SOQL");
  const source = (str(env, "HFC_ALLOCATION_SOURCE") ?? (allocationSoql ? "salesforce" : "upload")).toLowerCase();
  if (source !== "salesforce" && source !== "upload") problems.push(`HFC_ALLOCATION_SOURCE must be salesforce or upload`);
  if (source === "salesforce" && !allocationSoql) problems.push("HFC_ALLOCATION_SOURCE=salesforce needs HFC_ALLOCATION_SOQL");

  const config: Config = {
    appName: str(env, "HFC_APP_NAME") ?? "Hero FinCorp Assist",
    demoMode: bool(env, "HFC_DEMO_MODE", false),
    environmentLabel: str(env, "HFC_ENV_LABEL") ?? "unlabelled",
    utcOffsetMinutes: offset,
    slack: {
      botToken: str(env, "SLACK_BOT_TOKEN"),
      signingSecret: str(env, "SLACK_SIGNING_SECRET"),
      appId: str(env, "SLACK_APP_ID"),
      allowedTeamIds: list(env, "SLACK_ALLOWED_TEAM_IDS"),
      teamId: str(env, "SLACK_TEAM_ID"),
      adminIds: list(env, "HFC_ADMIN_SLACK_IDS"),
      managerIds: list(env, "HFC_DEFAULT_MANAGER_SLACK_IDS"),
      escalationChannel: str(env, "HFC_ESCALATION_CHANNEL_ID"),
      approvalsLogChannel: str(env, "HFC_APPROVALS_LOG_CHANNEL_ID"),
      syncLogChannel: str(env, "HFC_SF_SYNC_LOG_CHANNEL_ID"),
      managerChannel: str(env, "HFC_MANAGER_CHANNEL_ID"),
      associateOverride: str(env, "HFC_DEMO_ASSOCIATE_SLACK_ID"),
      slashCommand: str(env, "HFC_SLASH_COMMAND") ?? "/hfc",
    },
    salesforce: {
      mode: (["live", "simulate", "off"].includes(mode) ? mode : "simulate") as Config["salesforce"]["mode"],
      loginUrl,
      audience: str(env, "SF_JWT_AUDIENCE") ?? (isSandboxLogin ? "https://test.salesforce.com" : "https://login.salesforce.com"),
      consumerKey: str(env, "SF_CONSUMER_KEY"),
      integrationUsername: str(env, "SF_INTEGRATION_USERNAME"),
      privateKey: normalisePem(str(env, "SF_PRIVATE_KEY")),
      apiVersion: (str(env, "SF_API_VERSION") ?? "v61.0").replace(/^(\d)/, "v$1"),
      identityMatch: list(env, "SF_IDENTITY_MATCH", ["email", "username", "federationId"]).filter(
        (m): m is "email" | "username" | "federationId" => ["email", "username", "federationId"].includes(m),
      ),
      usernameSuffix: str(env, "SF_USERNAME_SUFFIX") ?? "",
      webhookSecret: str(env, "SF_WEBHOOK_SECRET"),
    },
    support: {
      channels: json<Record<string, string>>(env, "HFC_SUPPORT_CHANNELS", {}, problems),
      teamChannel: str(env, "HFC_SUPPORT_TEAM_CHANNEL_ID"),
    },
    agent: {
      id: str(env, "HFC_AGENT_ID"),
      consumerKey: str(env, "HFC_AGENT_CONSUMER_KEY"),
      label: str(env, "HFC_AGENT_LABEL") ?? "Document Collection Agent",
    },
    approvals: {
      enabled: bool(env, "HFC_APPROVALS_ENABLED", true),
      title: str(env, "HFC_APPROVAL_TITLE") ?? "Credit deviation approval",
      processNames: list(env, "HFC_APPROVAL_PROCESS_NAMES"),
      displayFields: json<Record<string, string[]>>(env, "HFC_APPROVAL_DISPLAY_FIELDS", {}, problems),
      actAsApprover: bool(env, "SF_ACT_AS_APPROVER", true),
      fallbackToIntegrationUser: bool(env, "SF_APPROVAL_FALLBACK_TO_INTEGRATION", false),
      maxPerPoll: int(env, "HFC_APPROVALS_MAX_PER_POLL", 50),
      backfillDays: int(env, "HFC_APPROVALS_BACKFILL_DAYS", 7),
    },
    collections: {
      enabled: bool(env, "HFC_COLLECTIONS_ENABLED", true),
      source: (source === "salesforce" ? "salesforce" : "upload") as "salesforce" | "upload",
      allocationSoql,
      allocationFields: json(env, "HFC_ALLOCATION_FIELDS", {}, problems),
      recipes,
      actAsAgent: bool(env, "SF_ACT_AS_AGENT", false),
      paymentModes: list(env, "HFC_PAYMENT_MODES", DEFAULT_PAYMENT_MODES),
      refusalReasons: list(env, "HFC_REFUSAL_REASONS", DEFAULT_REFUSAL_REASONS),
      workDays: list(env, "HFC_WORK_DAYS", ["1", "2", "3", "4", "5", "6"]).map(Number).filter((n) => n >= 0 && n <= 6),
      dayStart,
      nudgeTimes,
      reminderTime,
      maxFileBytes: int(env, "HFC_MAX_FILE_MB", 10) * 1024 * 1024,
      // Needs the files:read scope. Off = no photo field, no CSV upload button.
      fileUploads: bool(env, "HFC_FILE_UPLOADS", true),
      // Off = morning list and nudges only run when triggered (demo).
      autoCheckpoints: bool(env, "HFC_AUTO_CHECKPOINTS", true),
      // On = promise-to-pay / revisit reminders arrive ~1 minute after logging (demo).
      fastReminders: bool(env, "HFC_FAST_REMINDERS", false),
    },
  };

  for (const o of OUTCOMES) {
    if (!Array.isArray(config.collections.recipes[o])) problems.push(`HFC_OUTCOME_RECIPES.${o} must be an array`);
  }
  if (config.approvals.enabled && config.approvals.processNames.length === 0) {
    problems.push("HFC_APPROVAL_PROCESS_NAMES is empty — every pending Salesforce approval will be routed to Slack");
  }
  if (config.salesforce.mode === "live") {
    for (const [k, v] of [
      ["SF_CONSUMER_KEY", config.salesforce.consumerKey],
      ["SF_INTEGRATION_USERNAME", config.salesforce.integrationUsername],
      ["SF_PRIVATE_KEY", config.salesforce.privateKey],
    ] as const) {
      if (!v) problems.push(`SF_MODE=live but ${k} is not set`);
    }
  }
  if (!config.slack.botToken) problems.push("SLACK_BOT_TOKEN is not set");
  if (!config.slack.signingSecret) problems.push("SLACK_SIGNING_SECRET is not set — every Slack request will be rejected");

  return { config, problems };
}

let cached: { key: string; value: { config: Config; problems: string[] } } | undefined;
/** Cached per isolate; recomputed if the environment changes. */
export function getConfig(): Config {
  const key = JSON.stringify(process.env);
  if (!cached || cached.key !== key) cached = { key, value: loadConfig(process.env) };
  return cached.value.config;
}
export function getConfigProblems(): string[] {
  getConfig();
  return cached!.value.problems;
}
