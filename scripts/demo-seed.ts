// Seeds the demo for the presenter. Reads the presenter's Slack ID from
// .env.demo.local (HFC_PRESENTER_SLACK_ID) and the sample PDFs from
// demo/demo_files, then calls admin/demo:seed on the Convex deployment.
//
//   npm run demo:seed               seed (or re-seed) everything
//   npm run demo:seed -- --no-sf    Slack-side data only

import { spawnSync } from "node:child_process";
import { CONVEX, NODE } from "./bin";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { loadDemoEnv } from "./demo-env";

const env = loadDemoEnv();
const presenter = env.HFC_PRESENTER_SLACK_ID;
if (!presenter) {
  console.error("Set HFC_PRESENTER_SLACK_ID in .env.demo.local");
  process.exit(1);
}
const dir = "demo/demo_files";
const documents = existsSync(dir)
  ? readdirSync(dir)
      .filter((f) => f.endsWith(".pdf"))
      .map((fileName) => ({ fileName, base64: readFileSync(`${dir}/${fileName}`).toString("base64") }))
  : [];
const args = { presenterSlackId: presenter, documents, skipSalesforce: process.argv.includes("--no-sf") };
const res = spawnSync(NODE, [CONVEX, "run", "admin/demo:seed", JSON.stringify(args)], { stdio: "inherit", env: { ...process.env, CONVEX_AGENT_MODE: "anonymous" } });
process.exit(res.status ?? 1);
