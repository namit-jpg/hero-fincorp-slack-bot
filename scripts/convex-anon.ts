// Runs the Convex CLI against the local anonymous deployment, on any OS.
//   tsx scripts/convex-anon.ts run admin/setup:healthCheck
// (Replaces the `CONVEX_AGENT_MODE=anonymous convex …` form, which Windows shells don't understand.)
import { spawnSync } from "node:child_process";
import { CONVEX, NODE } from "./bin";

const res = spawnSync(NODE, [CONVEX, ...process.argv.slice(2)], { stdio: "inherit", env: { ...process.env, CONVEX_AGENT_MODE: "anonymous" } });
process.exit(res.status ?? 1);
