// Helpers used inside actions to get a Slack or Salesforce client.

import { internal } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import { getConfig } from "../lib/config";
import { Slack } from "../lib/slackApi";
import { SalesforceApiError, SalesforceClient, requestToken } from "../lib/salesforce";

/**
 * Pass the action ctx so that, in demo mode, every message the app posts is
 * recorded and `admin/demo:reset` can delete it again.
 */
export function slackClient(ctx?: Pick<ActionCtx, "runMutation">): Slack {
  const cfg = getConfig();
  if (!cfg.slack.botToken) throw new Error("SLACK_BOT_TOKEN is not set");
  const onPost = ctx && cfg.demoMode ? (channel: string, ts: string) => ctx.runMutation(internal.core.store.trackMessage, { channel, ts }) : undefined;
  return new Slack(cfg.slack.botToken, cfg.slack.teamId, onPost);
}

const TOKEN_TTL_MS = 25 * 60_000; // refresh well inside any org session timeout

export function sfReadsEnabled(): boolean {
  const cfg = getConfig();
  return cfg.salesforce.mode !== "off" && !!cfg.salesforce.consumerKey && !!cfg.salesforce.privateKey && !!cfg.salesforce.integrationUsername;
}

async function freshToken(ctx: ActionCtx, username: string, force: boolean) {
  const cfg = getConfig().salesforce;
  if (!force) {
    const cached = await ctx.runQuery(internal.core.store.getSfToken, { username });
    if (cached && Date.now() - cached.issuedAt < TOKEN_TTL_MS) {
      return { accessToken: cached.accessToken, instanceUrl: cached.instanceUrl };
    }
  }
  if (!cfg.consumerKey || !cfg.privateKey) throw new Error("Salesforce is not configured (SF_CONSUMER_KEY / SF_PRIVATE_KEY)");
  const token = await requestToken({
    loginUrl: cfg.loginUrl,
    consumerKey: cfg.consumerKey,
    username,
    audience: cfg.audience,
    privateKeyPem: cfg.privateKey,
  });
  await ctx.runMutation(internal.core.store.saveSfToken, { username, ...token });
  return token;
}

/**
 * Runs fn with a Salesforce client logged in as `username` (default: the
 * integration user). Retries once with a fresh token if the session expired.
 */
export async function withSalesforce<T>(
  ctx: ActionCtx,
  fn: (sf: SalesforceClient) => Promise<T>,
  username?: string,
): Promise<T> {
  const cfg = getConfig().salesforce;
  const user = username ?? cfg.integrationUsername;
  if (!user) throw new Error("SF_INTEGRATION_USERNAME is not set");
  if (cfg.mode === "off") throw new Error("Salesforce is switched off (SF_MODE=off)");
  let token = await freshToken(ctx, user, false);
  try {
    return await fn(new SalesforceClient(token, cfg.apiVersion));
  } catch (err) {
    if (err instanceof SalesforceApiError && err.status === 401) {
      token = await freshToken(ctx, user, true);
      return await fn(new SalesforceClient(token, cfg.apiVersion));
    }
    throw err;
  }
}

/** Instance URL for building record links, from any cached token. */
export async function sfInstanceUrl(ctx: ActionCtx): Promise<string | undefined> {
  const cfg = getConfig().salesforce;
  if (!cfg.integrationUsername) return undefined;
  const cached = await ctx.runQuery(internal.core.store.getSfToken, { username: cfg.integrationUsername });
  return cached?.instanceUrl;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
