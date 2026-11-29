// Chat with the Agentforce agent from the bot's DM, through the Agent API.
//
// Agentforce agents in Slack can't take file uploads, so the bot is the front
// end: a typed message is relayed to the agent; a shared file is first saved
// to Salesforce as a File, and the agent is told its ContentDocument Id so its
// actions can file it against the loan application.
//
// Auth: JWT bearer with the same key pair as the rest of the app, through the
// "HFC Agent API" connected app (scopes api, chatbot_api, sfap_api; JWT-based
// access tokens on). The agent runs as the Slack user's linked Salesforce user,
// or the integration user if there is no link.

import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, type ActionCtx } from "../_generated/server";
import { errorMessage, slackClient, withSalesforce } from "../core/clients";
import { resolveSlackUser } from "../core/identity";
import { getConfig } from "../lib/config";
import { buildJwtAssertion, bytesToBase64 } from "../lib/salesforce";

const SESSION_IDLE_MS = 30 * 60_000;
const TOKEN_TTL_MS = 20 * 60_000;
const RESET_WORDS = /^(reset|restart|start over|new|new session)$/i;

type AgentToken = { accessToken: string; apiUrl: string; instanceUrl: string };
type Session = { sessionId: string; seq: number; at: number; sfUsername: string };

export function agentEnabled(): boolean {
  const cfg = getConfig();
  return !!cfg.agent.id && !!cfg.agent.consumerKey && !!cfg.salesforce.privateKey;
}

async function agentToken(ctx: ActionCtx, username: string): Promise<AgentToken> {
  const key = `agent.token.${username}`;
  const cached = await ctx.runQuery(internal.core.store.kvGet, { key });
  if (cached?.value && Date.now() - cached.updatedAt < TOKEN_TTL_MS) return cached.value as AgentToken;
  const cfg = getConfig();
  const assertion = await buildJwtAssertion({
    consumerKey: cfg.agent.consumerKey!,
    username,
    audience: cfg.salesforce.audience,
    privateKeyPem: cfg.salesforce.privateKey!,
  });
  const res = await fetch(`${cfg.salesforce.loginUrl}/services/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
  });
  const data = (await res.json()) as any;
  if (!data.access_token) throw new Error(`Agent API login for ${username} failed: ${data.error ?? res.status} ${data.error_description ?? ""}`);
  const token: AgentToken = {
    accessToken: data.access_token,
    apiUrl: `${data.api_instance_url ?? "https://api.salesforce.com"}/einstein/ai-agent/v1`,
    instanceUrl: data.instance_url,
  };
  await ctx.runMutation(internal.core.store.kvSet, { key, value: token });
  return token;
}

async function agentCall(token: AgentToken, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  const res = await fetch(`${token.apiUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token.accessToken}`, "Content-Type": "application/json", ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

function replyText(data: any): string {
  const parts = (data?.messages ?? [])
    .map((m: any) => m?.message ?? m?.text ?? "")
    .filter((t: string) => t && t.trim());
  return parts.join("\n\n");
}

async function startSession(ctx: ActionCtx, slackUserId: string, sfUsername: string): Promise<{ session: Session; welcome: string }> {
  const cfg = getConfig();
  const token = await agentToken(ctx, sfUsername);
  const { status, data } = await agentCall(token, "POST", `/agents/${cfg.agent.id}/sessions`, {
    externalSessionKey: crypto.randomUUID(),
    instanceConfig: { endpoint: token.instanceUrl },
    streamingCapabilities: { chunkTypes: ["Text"] },
    bypassUser: false,
  });
  if (status >= 400 || !data.sessionId) throw new Error(`Could not start an agent session (${status}): ${JSON.stringify(data).slice(0, 300)}`);
  const session: Session = { sessionId: data.sessionId, seq: 0, at: Date.now(), sfUsername };
  await ctx.runMutation(internal.core.store.kvSet, { key: `agent.session.${slackUserId}`, value: session });
  return { session, welcome: replyText(data) };
}

async function endSession(ctx: ActionCtx, slackUserId: string) {
  const row = await ctx.runQuery(internal.core.store.kvGet, { key: `agent.session.${slackUserId}` });
  const session = row?.value as Session | null;
  if (!session) return;
  try {
    const token = await agentToken(ctx, session.sfUsername);
    await agentCall(token, "DELETE", `/sessions/${session.sessionId}`, undefined, { "x-session-end-reason": "UserRequest" });
  } catch {
    // An expired session is already gone.
  }
  await ctx.runMutation(internal.core.store.kvSet, { key: `agent.session.${slackUserId}`, value: null });
}

async function send(ctx: ActionCtx, slackUserId: string, session: Session, text: string): Promise<{ status: number; reply: string }> {
  const token = await agentToken(ctx, session.sfUsername);
  const seq = session.seq + 1;
  const { status, data } = await agentCall(token, "POST", `/sessions/${session.sessionId}/messages`, {
    message: { sequenceId: seq, type: "Text", text },
  });
  if (status < 400) {
    await ctx.runMutation(internal.core.store.kvSet, { key: `agent.session.${slackUserId}`, value: { ...session, seq, at: Date.now() } });
  }
  return { status, reply: status < 400 ? replyText(data) : JSON.stringify(data).slice(0, 300) };
}

/** Saves a Slack file to Salesforce (unlinked; the agent's action files it) and returns its ContentDocument Id. */
async function saveFileToSalesforce(ctx: ActionCtx, fileId: string, sfUsername: string): Promise<{ contentDocumentId: string; name: string }> {
  const cfg = getConfig();
  const slack = slackClient(ctx);
  const info = await slack.fileInfo(fileId);
  const file = info.file;
  const bytes = await slack.download(file.url_private_download, cfg.collections.maxFileBytes);
  const base64 = bytesToBase64(new Uint8Array(bytes));
  const name: string = file.name ?? file.title ?? "document";
  return withSalesforce(
    ctx,
    async (sf) => {
      const created = await sf.uploadFile({ title: name.replace(/\.[^.]+$/, ""), fileName: name, base64 });
      const rows = await sf.query<{ ContentDocumentId: string }>(`SELECT ContentDocumentId FROM ContentVersion WHERE Id = '${created.id}'`);
      return { contentDocumentId: rows[0].ContentDocumentId, name };
    },
    sfUsername,
  );
}

export const relay = internalAction({
  args: {
    slackUserId: v.string(),
    channel: v.string(),
    text: v.string(),
    fileIds: v.array(v.string()),
  },
  handler: async (ctx, { slackUserId, channel, text, fileIds }) => {
    const cfg = getConfig();
    const slack = slackClient(ctx);
    const placeholder = await slack.postMessage(channel, fileIds.length ? "📎 Saving your document to Salesforce…" : "💬 …");
    const reply = (t: string) =>
      slack.update(channel, placeholder.ts, t, [{ type: "section", text: { type: "mrkdwn", text: t.slice(0, 2900) } }]).catch(() => slack.postMessage(channel, t));

    try {
      const identity = await resolveSlackUser(ctx, slackUserId).catch(() => null);
      const sfUsername = identity?.sfUsername ?? cfg.salesforce.integrationUsername!;

      if (RESET_WORDS.test(text.trim()) && fileIds.length === 0) {
        await endSession(ctx, slackUserId);
        const { welcome } = await startSession(ctx, slackUserId, sfUsername);
        await reply(`🔄 Started a new conversation with the ${cfg.agent.label}.\n\n${welcome}`);
        return;
      }

      let message = text.trim();
      if (fileIds.length) {
        const saved = await saveFileToSalesforce(ctx, fileIds[0], sfUsername);
        await slack.update(channel, placeholder.ts, `📎 Saved *${saved.name}* to Salesforce. Asking the agent to process it…`).catch(() => {});
        message = `${message || "I have uploaded the document."}\n[Uploaded file "${saved.name}", contentDocumentId: ${saved.contentDocumentId}. Pass this contentDocumentId to the document action.]`;
        await ctx.runMutation(internal.core.store.audit, { actorSlackId: slackUserId, action: "agent.file.saved", target: saved.contentDocumentId, ok: true });
      }
      if (!message) return;

      const row = await ctx.runQuery(internal.core.store.kvGet, { key: `agent.session.${slackUserId}` });
      let session = row?.value as Session | null;
      if (!session || Date.now() - session.at > SESSION_IDLE_MS || session.sfUsername !== sfUsername) {
        session = (await startSession(ctx, slackUserId, sfUsername)).session;
      }
      let res = await send(ctx, slackUserId, session, message);
      if (res.status === 404 || res.status === 410 || res.status === 401) {
        // Session expired on the agent side, or the token did: start over once.
        await ctx.runMutation(internal.core.store.kvSet, { key: `agent.token.${sfUsername}`, value: null });
        session = (await startSession(ctx, slackUserId, sfUsername)).session;
        res = await send(ctx, slackUserId, session, message);
      }
      if (res.status >= 400) throw new Error(`Agent API ${res.status}: ${res.reply}`);
      await reply(res.reply || "_(no response from the agent)_");
    } catch (err) {
      await ctx.runMutation(internal.core.store.audit, { actorSlackId: slackUserId, action: "agent.relay", ok: false, detail: errorMessage(err) });
      await reply(`⚠️ ${errorMessage(err).slice(0, 500)}\nType \`reset\` to start a new conversation.`);
    }
  },
});
