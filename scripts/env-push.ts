// Loads a dotenv-style file into a Convex deployment's environment.
//
//   npm run env:push -- env/warpdrive-test.env            (dev deployment)
//   npm run env:push -- env/hero-fincorp.env --prod       (production deployment)
//   npm run env:push -- env/hero-fincorp.env --prod --dry-run
//
// Values are never printed. SF_PRIVATE_KEY_FILE=path/to/server.key is read
// and stored as SF_PRIVATE_KEY. Empty values are skipped (not unset).

import { spawnSync } from "node:child_process";
import { CONVEX, NODE } from "./bin";
import { existsSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const passthrough = args.filter((a) => a === "--prod" || a.startsWith("--deployment") || a.startsWith("--preview-name"));
const dryRun = args.includes("--dry-run");
const skip = new Set(args.filter((a) => a.startsWith("--skip=")).map((a) => a.slice(7)));
if (!file || !existsSync(file)) {
  console.error("Usage: npm run env:push -- <env file> [--prod] [--dry-run]");
  process.exit(1);
}

function parse(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2];
    // Single-quoted values may span lines (JSON recipes, SOQL).
    if (value.startsWith("'")) {
      value = value.slice(1);
      while (!value.endsWith("'") && i + 1 < lines.length) value += "\n" + lines[++i];
      value = value.replace(/'$/, "");
    } else if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    else value = value.replace(/(^|\s+)#.*$/, "").trim();
    out[m[1]] = value;
  }
  return out;
}

const vars = parse(readFileSync(file, "utf8"));
if (vars.SF_PRIVATE_KEY_FILE) {
  if (!existsSync(vars.SF_PRIVATE_KEY_FILE)) {
    console.error(`SF_PRIVATE_KEY_FILE not found: ${vars.SF_PRIVATE_KEY_FILE}`);
    process.exit(1);
  }
  vars.SF_PRIVATE_KEY = readFileSync(vars.SF_PRIVATE_KEY_FILE, "utf8").trim();
  delete vars.SF_PRIVATE_KEY_FILE;
}

let failed = 0;
for (const [key, value] of Object.entries(vars)) {
  if (skip.has(key)) continue;
  if (value === "") {
    console.log(`skip  ${key} (empty)`);
    continue;
  }
  if (dryRun) {
    console.log(`would set ${key} (${value.length} chars)`);
    continue;
  }
  const res = spawnSync(NODE, [CONVEX, "env", "set", ...passthrough, key, "--", value], { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" });
  if (res.status === 0) console.log(`set   ${key}`);
  else {
    failed++;
    console.error(`FAIL  ${key}: ${(res.stderr || "").split("\n").find((l) => l.trim()) ?? "error"}`);
  }
}
process.exit(failed ? 1 : 0);
