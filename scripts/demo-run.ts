// One command for the demo: the Convex dev backend + the Socket Mode bridge.
//   npm run demo
import { spawn, type ChildProcess } from "node:child_process";
import { CONVEX, NODE, TSX } from "./bin";

const procs: ChildProcess[] = [
  spawn(NODE, [CONVEX, "dev", "--tail-logs", "disable"], { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, CONVEX_AGENT_MODE: "anonymous" } }),
];
async function waitForBackend() {
  const { loadDemoEnv } = await import("./demo-env");
  for (let i = 0; i < 90; i++) {
    const site = loadDemoEnv().CONVEX_SITE_URL;
    try {
      if (site && (await fetch(`${site}/health`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("Convex did not come up");
}
waitForBackend()
  .then(() => procs.push(spawn(NODE, [TSX, "scripts/socket-bridge.ts"], { stdio: "inherit" })))
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
const stop = () => {
  for (const p of procs) p.kill("SIGINT");
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
