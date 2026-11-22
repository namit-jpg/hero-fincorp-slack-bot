import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// New and changed Salesforce approvals. The webhook (/salesforce/approvals)
// makes this near-instant; the poll is the safety net.
crons.interval("approvals poll", { minutes: 1 }, internal.approvals.actions.poll, { reason: "cron" });

// Collections checkpoints (morning list, nudges, end-of-day). Times come from
// HFC_DAY_START / HFC_NUDGE_TIMES; this only decides whether one is due.
crons.interval("collections checkpoints", { minutes: 5 }, internal.collections.actions.tick, {});

crons.daily("prune", { hourUTC: 21, minuteUTC: 30 }, internal.core.store.prune, {});

export default crons;
