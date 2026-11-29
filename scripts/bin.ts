// Entry points of the CLIs the demo scripts run. Spawning them through the
// current Node binary works the same on macOS, Linux and Windows, where
// spawning "npx" without a shell fails (it is npx.cmd there).
// Paths are relative to the repo root, which is where npm runs scripts.
export const CONVEX = "node_modules/convex/bin/main.js";
export const TSX = "node_modules/tsx/dist/cli.mjs";
export const NODE = process.execPath;
