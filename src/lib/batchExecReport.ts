import type { BatchExecResult } from "../types";

export interface BatchExecRunSnapshot {
  command: string;
  targetSessionIds: string[];
  targetLabels: string[];
  timeoutSecs: number;
  startedAt: string;
  finishedAt: string;
  results: BatchExecResult[];
}

export function resolveBatchResultStatus(r: BatchExecResult): "ok" | "failed" | "unknown" {
  if (r.status === "unknown") return "unknown";
  if (r.status === "failed") return "failed";
  if (r.status === "ok") return "ok";
  return r.ok ? "ok" : "failed";
}

export function formatTruncationNotice(r: BatchExecResult): string | null {
  const parts: string[] = [];
  if (r.stdoutTruncated) {
    parts.push(`stdout 已截断（省略 ${r.stdoutDroppedBytes ?? 0} 字节）`);
  }
  if (r.stderrTruncated) {
    parts.push(`stderr 已截断（省略 ${r.stderrDroppedBytes ?? 0} 字节）`);
  }
  return parts.length > 0 ? parts.join("；") : null;
}

/**
 * Render a Markdown inspection report strictly from an immutable single-run snapshot
 * (never from live mutable command input or the later export timestamp) (#7, #8).
 */
export function formatBatchExecReportMarkdown(snapshot: BatchExecRunSnapshot): string {
  const results = snapshot.results;
  const okCount = results.filter((r) => resolveBatchResultStatus(r) === "ok").length;
  const unknownCount = results.filter((r) => resolveBatchResultStatus(r) === "unknown").length;
  const failCount = results.length - okCount - unknownCount;
  const truncatedCount = results.filter((r) => r.stdoutTruncated || r.stderrTruncated).length;

  const summaryParts = [
    `Total ${results.length}`,
    `Succeeded ${okCount}`,
    `Failed ${failCount}`,
  ];
  if (unknownCount > 0) summaryParts.push(`Unknown ${unknownCount}`);
  if (truncatedCount > 0) summaryParts.push(`Truncated ${truncatedCount}`);

  const lines: string[] = [
    `# Nebula SSH Batch Inspection Report`,
    ``,
    `- **Started At**: ${snapshot.startedAt}`,
    `- **Finished At**: ${snapshot.finishedAt}`,
    `- **Command**: \`${snapshot.command}\``,
    `- **Targets (${snapshot.targetLabels.length})**: ${snapshot.targetLabels.join(", ")}`,
    `- **Summary**: ${summaryParts.join(" | ")}`,
    ``,
  ];

  for (const r of results) {
    const status = resolveBatchResultStatus(r);
    const statusLabel = status === "ok" ? "OK" : status === "unknown" ? "UNKNOWN" : "FAILED";
    const metaParts = [
      `Status: **${statusLabel}**`,
      `Exit Code: \`${r.exitCode ?? "-"}\``,
    ];
    if (r.exitSignal) {
      metaParts.push(`Signal: \`${r.exitSignal}\``);
    }
    metaParts.push(`Duration: ${r.durationMs} ms`);

    lines.push(`## ${r.sessionName} (${r.host})`);
    lines.push(`- ${metaParts.join(" | ")}`);
    if (r.error) lines.push(`- Error: ${r.error}`);
    const truncNote = formatTruncationNotice(r);
    if (truncNote) {
      lines.push(`- **Warning**: ${truncNote}`);
    }
    if (r.stdout.trim()) {
      lines.push("", "```text", r.stdout.trimEnd(), "```");
    }
    if (r.stderr.trim()) {
      lines.push("", "**stderr:**", "```text", r.stderr.trimEnd(), "```");
    }
    lines.push("");
  }

  return lines.join("\n");
}
