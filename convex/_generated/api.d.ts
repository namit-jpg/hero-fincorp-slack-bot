/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as admin_demo from "../admin/demo.js";
import type * as admin_report from "../admin/report.js";
import type * as admin_setup from "../admin/setup.js";
import type * as agent_chat from "../agent/chat.js";
import type * as approvals_actions from "../approvals/actions.js";
import type * as approvals_model from "../approvals/model.js";
import type * as approvals_ui from "../approvals/ui.js";
import type * as collections_actions from "../collections/actions.js";
import type * as collections_model from "../collections/model.js";
import type * as collections_ui from "../collections/ui.js";
import type * as core_clients from "../core/clients.js";
import type * as core_identity from "../core/identity.js";
import type * as core_store from "../core/store.js";
import type * as crons from "../crons.js";
import type * as http from "../http.js";
import type * as lib_config from "../lib/config.js";
import type * as lib_csv from "../lib/csv.js";
import type * as lib_recipes from "../lib/recipes.js";
import type * as lib_salesforce from "../lib/salesforce.js";
import type * as lib_slackApi from "../lib/slackApi.js";
import type * as lib_slackVerify from "../lib/slackVerify.js";
import type * as lib_time from "../lib/time.js";
import type * as slack_dispatch from "../slack/dispatch.js";
import type * as slack_home from "../slack/home.js";
import type * as slack_http from "../slack/http.js";
import type * as support_actions from "../support/actions.js";
import type * as support_model from "../support/model.js";
import type * as support_ui from "../support/ui.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  "admin/demo": typeof admin_demo;
  "admin/report": typeof admin_report;
  "admin/setup": typeof admin_setup;
  "agent/chat": typeof agent_chat;
  "approvals/actions": typeof approvals_actions;
  "approvals/model": typeof approvals_model;
  "approvals/ui": typeof approvals_ui;
  "collections/actions": typeof collections_actions;
  "collections/model": typeof collections_model;
  "collections/ui": typeof collections_ui;
  "core/clients": typeof core_clients;
  "core/identity": typeof core_identity;
  "core/store": typeof core_store;
  crons: typeof crons;
  http: typeof http;
  "lib/config": typeof lib_config;
  "lib/csv": typeof lib_csv;
  "lib/recipes": typeof lib_recipes;
  "lib/salesforce": typeof lib_salesforce;
  "lib/slackApi": typeof lib_slackApi;
  "lib/slackVerify": typeof lib_slackVerify;
  "lib/time": typeof lib_time;
  "slack/dispatch": typeof slack_dispatch;
  "slack/home": typeof slack_home;
  "slack/http": typeof slack_http;
  "support/actions": typeof support_actions;
  "support/model": typeof support_model;
  "support/ui": typeof support_ui;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
