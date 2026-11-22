// Health-check report shape and its Slack rendering.

export type Check = { area: string; name: string; status: "ok" | "warn" | "fail" | "skip"; detail: string };
export type Report = { at: number; environment: string; checks: Check[] };

const ICON = { ok: "✅", warn: "⚠️", fail: "❌", skip: "⚪" } as const;

export function formatReport(report: Report): any[] {
  const failing = report.checks.filter((c) => c.status === "fail").length;
  const warning = report.checks.filter((c) => c.status === "warn").length;
  const blocks: any[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Health check — ${report.environment}*\n${failing ? `❌ ${failing} failing` : "✅ nothing failing"}${warning ? ` · ⚠️ ${warning} warnings` : ""}`,
      },
    },
  ];
  const areas = [...new Set(report.checks.map((c) => c.area))];
  for (const area of areas) {
    const lines = report.checks
      .filter((c) => c.area === area)
      .map((c) => `${ICON[c.status]} *${c.name}* — ${c.detail.replace(/[<>]/g, "")}`.slice(0, 600));
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `*${area}*\n${lines.join("\n")}`.slice(0, 2900) } });
  }
  return blocks.slice(0, 50);
}

export function formatReportText(report: Report): string {
  return report.checks.map((c) => `${c.status.toUpperCase().padEnd(4)} [${c.area}] ${c.name}: ${c.detail}`).join("\n");
}
