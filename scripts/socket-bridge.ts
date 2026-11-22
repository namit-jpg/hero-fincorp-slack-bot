// Socket Mode bridge: lets an existing Socket Mode Slack app drive the Convex
// HTTP endpoints without a public URL or any change to the app's settings.
//
//   Slack ──websocket──▶ this process ──signed HTTP──▶ Convex /slack/*
//
// Each envelope is re-signed with SLACK_SIGNING_SECRET (a local value shared
// with the Convex deployment — Socket Mode itself is authenticated by the
// xapp- token), forwarded, and acknowledged with whatever Convex returns, so
// modal validation errors and slash command replies behave exactly as over HTTP.
//
// Run only ONE Socket Mode client per app: Slack spreads events across every
// open connection, so a second bot (e.g. the old Python demo) would swallow
// half the clicks.

import { createHmac } from "node:crypto";
import { loadDemoEnv } from "./demo-env";

const env = loadDemoEnv();
const APP_TOKEN = env.SLACK_APP_TOKEN;
const SECRET = env.SLACK_SIGNING_SECRET;
const SITE = (process.env.CONVEX_SITE_URL || env.CONVEX_SITE_URL || "").replace(/\/+$/, "");
if (!APP_TOKEN?.startsWith("xapp-") || !SECRET || !SITE) {
  console.error("Need SLACK_APP_TOKEN (xapp-…), SLACK_SIGNING_SECRET and CONVEX_SITE_URL — see .env.demo.local");
  process.exit(1);
}

const ROUTES: Record<string, { path: string; encode: (p: any) => { body: string; type: string } }> = {
  events_api: { path: "/slack/events", encode: (p) => ({ body: JSON.stringify(p), type: "application/json" }) },
  interactive: { path: "/slack/interactivity", encode: (p) => ({ body: `payload=${encodeURIComponent(JSON.stringify(p))}`, type: "application/x-www-form-urlencoded" }) },
  slash_commands: { path: "/slack/commands", encode: (p) => ({ body: new URLSearchParams(p).toString(), type: "application/x-www-form-urlencoded" }) },
};

const stamp = () => new Date().toTimeString().slice(0, 8);
const log = (...a: unknown[]) => console.log(`[bridge ${stamp()}]`, ...a);

async function forward(type: string, payload: any): Promise<unknown | undefined> {
  const route = ROUTES[type];
  if (!route) return undefined;
  const { body, type: contentType } = route.encode(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = "v0=" + createHmac("sha256", SECRET).update(`v0:${ts}:${body}`).digest("hex");
  const res = await fetch(SITE + route.path, {
    method: "POST",
    headers: { "Content-Type": contentType, "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": sig },
    body,
    signal: AbortSignal.timeout(2800),
  });
  const text = await res.text();
  if (res.status >= 400) log(`⚠️  ${route.path} → ${res.status} ${text.slice(0, 200)}`);
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function describe(type: string, p: any): string {
  if (type === "events_api") return `event ${p.event?.type}`;
  if (type === "interactive") return `${p.type} ${p.actions?.[0]?.action_id ?? p.view?.callback_id ?? ""}`;
  if (type === "slash_commands") return `${p.command} ${p.text ?? ""}`;
  return type;
}

let attempt = 0;
async function connect(): Promise<void> {
  const res = await fetch("https://slack.com/api/apps.connections.open", { method: "POST", headers: { Authorization: `Bearer ${APP_TOKEN}` } });
  const data = (await res.json()) as any;
  if (!data.ok) throw new Error(`apps.connections.open: ${data.error}`);
  const ws = new WebSocket(data.url);
  let closedOnPurpose = false;
  ws.onopen = () => {
    attempt = 0;
  };
  ws.onmessage = async (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.type === "hello") return log(`connected to Slack, forwarding to ${SITE}`);
    if (msg.type === "disconnect") {
      log(`Slack asked to reconnect (${msg.reason})`);
      closedOnPurpose = true;
      connect().catch(retry);
      setTimeout(() => ws.close(), 1000);
      return;
    }
    if (!msg.envelope_id) return;
    let payload: unknown;
    try {
      payload = await forward(msg.type, msg.payload);
      log(describe(msg.type, msg.payload));
    } catch (err) {
      log(`⚠️  ${describe(msg.type, msg.payload)} failed: ${(err as Error).message}`);
    }
    ws.send(JSON.stringify(payload === undefined ? { envelope_id: msg.envelope_id } : { envelope_id: msg.envelope_id, payload }));
  };
  ws.onclose = () => {
    if (!closedOnPurpose) {
      log("connection closed — reconnecting");
      retry();
    }
  };
  ws.onerror = () => {};
}

function retry(err?: unknown) {
  if (err) log(`⚠️  ${(err as Error).message}`);
  const wait = Math.min(30, 2 ** attempt++);
  setTimeout(() => connect().catch(retry), wait * 1000);
}

connect().catch(retry);
