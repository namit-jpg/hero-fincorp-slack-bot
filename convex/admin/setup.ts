// Install-call tooling. Both are internal actions, run from the CLI:
//
//   npx convex run admin/setup:healthCheck            (or --prod)
//   npx convex run admin/setup:setup '{"createChannels": true}'
//
// healthCheck changes nothing. It verifies Slack, Salesforce and every piece
// of configuration (including that each field in the outcome recipes exists
// and is createable in the client's org) and says exactly what is wrong.

import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";
import { fetchDetail, mapWorkitem, workitemQuery } from "../approvals/actions";
import { errorMessage, sfReadsEnabled, slackClient, withSalesforce } from "../core/clients";
import { OUTCOMES, getConfig, getConfigProblems } from "../lib/config";
import { soqlString } from "../lib/salesforce";
import { SlackApiError } from "../lib/slackApi";
import { formatReportText, type Check, type Report } from "./report";

export const REQUIRED_SCOPES = ["chat:write", "im:write", "im:history", "users:read", "users:read.email", "files:read", "commands"];
export const OPTIONAL_SCOPES = ["groups:read", "groups:write", "channels:read"];

export const healthCheck = internalAction({
  args: {},
  handler: async (ctx): Promise<Report> => {
    const cfg = getConfig();
    const checks: Check[] = [];
    const add = (area: string, name: string, status: Check["status"], detail: string) => checks.push({ area, name, status, detail });

    // ---- configuration
    const problems = getConfigProblems();
    if (problems.length) for (const p of problems) add("Configuration", "Environment", /not set|must|needs|invalid/i.test(p) ? "fail" : "warn", p);
    else add("Configuration", "Environment", "ok", `${cfg.environmentLabel} · SF_MODE=${cfg.salesforce.mode}`);

    // ---- Slack
    if (cfg.slack.botToken) {
      try {
        const slack = slackClient(ctx);
        const auth = await slack.call("auth.test");
        const scopes = String(auth.scopes ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        const missing = REQUIRED_SCOPES.filter((s) => !scopes.includes(s));
        add(
          "Slack",
          "Bot token",
          "ok",
          `${auth.team ?? "?"} (${auth.team_id ?? "?"})${auth.enterprise_id ? ` · Enterprise ${auth.enterprise_id}` : ""} as @${auth.user}`,
        );
        add("Slack", "Scopes", missing.length ? "fail" : "ok", missing.length ? `missing ${missing.join(", ")} — reinstall the app after adding them` : `${scopes.length} granted`);
        if (auth.is_enterprise_install && !cfg.slack.teamId) {
          add("Slack", "Org-wide install", "warn", "App is installed org-wide; set SLACK_TEAM_ID to the workspace ID so workspace-scoped calls (creating channels) work");
        }
        if (cfg.slack.allowedTeamIds.length === 0) add("Slack", "Allowed teams", "warn", "SLACK_ALLOWED_TEAM_IDS is empty — requests from any workspace with a valid signature are accepted");
        for (const [label, id] of [
          ["Escalation channel", cfg.slack.escalationChannel],
          ["Approvals log channel", cfg.slack.approvalsLogChannel],
          ["Salesforce sync log channel", cfg.slack.syncLogChannel],
        ] as const) {
          if (!id) {
            add("Slack", label, "skip", "not configured");
            continue;
          }
          try {
            const info = await slack.call("conversations.info", { channel: id }, { form: true });
            add("Slack", label, info.channel?.is_member ? "ok" : "fail", info.channel?.is_member ? `#${info.channel.name}` : `#${info.channel?.name} — invite the app to the channel`);
          } catch (err) {
            add("Slack", label, "fail", err instanceof SlackApiError ? `${err.code} for ${id}` : errorMessage(err));
          }
        }
        for (const admin of cfg.slack.adminIds) {
          try {
            const u = await slack.userInfo(admin);
            add("Slack", "Admin", "ok", `${u.user?.real_name ?? admin}`);
          } catch (err) {
            add("Slack", "Admin", "fail", `${admin}: ${errorMessage(err)}`);
          }
        }
        if (!cfg.slack.adminIds.length) add("Slack", "Admin", "warn", "HFC_ADMIN_SLACK_IDS is empty — nobody can run admin commands");
      } catch (err) {
        add("Slack", "Bot token", "fail", errorMessage(err));
      }
    } else add("Slack", "Bot token", "fail", "SLACK_BOT_TOKEN is not set");
    add("Slack", "Signing secret", cfg.slack.signingSecret ? "ok" : "fail", cfg.slack.signingSecret ? "set" : "SLACK_SIGNING_SECRET is not set");

    // ---- Salesforce
    if (cfg.salesforce.mode === "off") add("Salesforce", "Connection", "skip", "SF_MODE=off");
    else if (!sfReadsEnabled()) add("Salesforce", "Connection", "fail", "SF_CONSUMER_KEY, SF_INTEGRATION_USERNAME and SF_PRIVATE_KEY are required");
    else {
      try {
        await withSalesforce(ctx, async (sf) => {
          const limits = await sf.limits();
          const api = limits.DailyApiRequests ?? {};
          add("Salesforce", "Connection", "ok", `${sf.instanceUrl} as ${cfg.salesforce.integrationUsername} · API used today ${api.Max - api.Remaining}/${api.Max}`);

          if (cfg.approvals.enabled) {
            if (cfg.approvals.processNames.length) {
              const defs = await sf.query(
                `SELECT DeveloperName, Name, State, TableEnumOrId FROM ProcessDefinition WHERE DeveloperName IN (${cfg.approvals.processNames.map(soqlString).join(", ")})`,
              );
              for (const name of cfg.approvals.processNames) {
                const d = defs.find((x: any) => x.DeveloperName === name);
                add("Approvals", `Process ${name}`, !d ? "fail" : d.State === "Active" ? "ok" : "warn", !d ? "not found in this org" : `${d.Name} on ${d.TableEnumOrId} (${d.State})`);
              }
            }
            const pending = await sf.query(workitemQuery(cfg.approvals.processNames, 200), 200);
            add("Approvals", "Pending work items", "ok", `${pending.length} pending now`);
            add(
              "Approvals",
              "Decision identity",
              cfg.approvals.actAsApprover ? "warn" : "ok",
              cfg.approvals.actAsApprover
                ? "Decisions are made as the approver (SF_ACT_AS_APPROVER=true): every approver's profile/permission set must be pre-authorised on the connected app"
                : "Decisions are made by the integration user, with the approver's name in the comment",
            );
          } else add("Approvals", "Module", "skip", "HFC_APPROVALS_ENABLED=false");

          if (cfg.collections.enabled) {
            if (cfg.collections.source === "salesforce" && cfg.collections.allocationSoql) {
              try {
                const soql = cfg.collections.allocationSoql.replaceAll("{today}", new Date().toISOString().slice(0, 10));
                const res = await sf.request<any>("GET", `/query?q=${encodeURIComponent(soql)}`);
                add("Collections", "Allocation query", "ok", `${res.totalSize} rows for today`);
              } catch (err) {
                add("Collections", "Allocation query", "fail", errorMessage(err));
              }
            } else add("Collections", "Allocation", "ok", "CSV upload from Slack (HFC_ALLOCATION_SOURCE=upload)");

            const objects = new Map<string, Set<string>>();
            for (const o of OUTCOMES) for (const step of cfg.collections.recipes[o] ?? []) {
              const set = objects.get(step.object) ?? new Set<string>();
              Object.keys(step.fields).forEach((f) => set.add(f));
              objects.set(step.object, set);
            }
            for (const [object, fields] of objects) {
              try {
                const d = await sf.describe(object);
                if (!d.createable) {
                  add("Collections", `Write to ${object}`, "fail", "the integration user cannot create this object");
                  continue;
                }
                const byName = new Map<string, any>(d.fields.map((f: any) => [f.name, f]));
                const bad = [...fields].filter((f) => !byName.get(f)?.createable);
                add("Collections", `Write to ${object}`, bad.length ? "fail" : "ok", bad.length ? `fields missing or not createable: ${bad.join(", ")}` : `${fields.size} fields mapped`);
              } catch (err) {
                add("Collections", `Write to ${object}`, "fail", errorMessage(err));
              }
            }
            add(
              "Collections",
              "Write mode",
              cfg.salesforce.mode === "live" ? "ok" : "warn",
              cfg.salesforce.mode === "live" ? "outcomes are written to Salesforce" : "SF_MODE=simulate — outcomes are built but NOT sent to Salesforce",
            );
          } else add("Collections", "Module", "skip", "HFC_COLLECTIONS_ENABLED=false");
        });
      } catch (err) {
        add("Salesforce", "Connection", "fail", errorMessage(err));
      }
    }

    const report: Report = { at: Date.now(), environment: cfg.environmentLabel, checks };
    console.log(formatReportText(report));
    await ctx.runMutation(internal.core.store.kvSet, { key: "health.last", value: report });
    return report;
  },
});

/**
 * One-off workspace setup. Optionally creates the two private ops channels
 * (needs groups:write) and invites the admins, then prints the env commands
 * to wire them up. Safe to re-run.
 */
export const setup = internalAction({
  args: { createChannels: v.optional(v.boolean()), escalationName: v.optional(v.string()), approvalsLogName: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const cfg = getConfig();
    const slack = slackClient(ctx);
    const out: string[] = [];
    const ensure = async (envName: string, current: string | undefined, name: string) => {
      if (current) {
        out.push(`${envName} already set (${current})`);
        return;
      }
      if (!args.createChannels) {
        out.push(`${envName} not set — pass {"createChannels": true} to create #${name}, or set it to an existing channel ID`);
        return;
      }
      let id: string;
      try {
        const res = await slack.call("conversations.create", { name, is_private: true }, { teamScoped: true });
        id = res.channel.id;
      } catch (err) {
        if (err instanceof SlackApiError && err.code === "name_taken") {
          out.push(`#${name} already exists but the app cannot see it — invite the app there and set ${envName} to its ID`);
          return;
        }
        throw err;
      }
      if (cfg.slack.adminIds.length) {
        await slack.call("conversations.invite", { channel: id, users: cfg.slack.adminIds.join(",") }).catch((err) => out.push(`invite to #${name}: ${errorMessage(err)}`));
      }
      out.push(`Created #${name}. Run: npx convex env set ${envName} ${id}`);
    };
    await ensure("HFC_ESCALATION_CHANNEL_ID", cfg.slack.escalationChannel, args.escalationName ?? "hfc-collections-escalations");
    await ensure("HFC_APPROVALS_LOG_CHANNEL_ID", cfg.slack.approvalsLogChannel, args.approvalsLogName ?? "hfc-approvals-log");
    for (const admin of cfg.slack.adminIds) await ctx.runAction(internal.slack.home.publish, { slackUserId: admin });
    await ctx.runMutation(internal.core.store.audit, { action: "admin.setup", ok: true, detail: out });
    console.log(out.join("\n"));
    return out;
  },
});

/**
 * Read-only: what the approvals module would route right now, with the card
 * detail it would show. Sends nothing to Slack.
 *   npx convex run admin/setup:previewApprovals '{"limit": 3}'
 */
export const previewApprovals = internalAction({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    const cfg = getConfig();
    const rows = await withSalesforce(ctx, (sf) => sf.query(workitemQuery(cfg.approvals.processNames, limit ?? 5), limit ?? 5));
    const out = [];
    for (const r of rows) {
      const item = mapWorkitem(r);
      out.push({ ...item, detail: await fetchDetail(ctx, item) });
    }
    return out;
  },
});
