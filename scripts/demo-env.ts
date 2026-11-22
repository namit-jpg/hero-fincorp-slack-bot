// Reads .env.demo.local (git-ignored) plus CONVEX_SITE_URL from .env.local.
import { existsSync, readFileSync } from "node:fs";

function parse(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith("#")) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

export function loadDemoEnv(): Record<string, string> {
  const local = parse(".env.local");
  const demo = parse(".env.demo.local");
  return { CONVEX_SITE_URL: local.CONVEX_SITE_URL ?? "", ...demo };
}
