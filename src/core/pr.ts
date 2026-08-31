import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { LedgerRow, RunReport, TaskSpec, VerifyResult } from "./types.js";
import type { CostMeter } from "./cost.js";

const execFileP = promisify(execFile);

/**
 * PR layer: opens pull requests via the `gh` CLI with evidence and an honest
 * cost line in every body. nightsmith NEVER merges — there is no merge
 * codepath anywhere in this codebase, and a grep-able test asserts it.
 */

export interface PrEvidence {
  task: TaskSpec;
  verify: VerifyResult;
  attempts: number;
}

export interface PrBodyInput {
  runId: string;
  evidence: PrEvidence[];
  meter: CostMeter;
  pricingKind: "api" | "subscription";
  diffStat?: string;
}

const OUTPUT_CAP = 3_000;

/** Build the PR body: tasks + verify output + cost line. */
export function buildPrBody(input: PrBodyInput): string {
  const lines: string[] = [
    `Automated overnight run \`${input.runId}\` by [nightsmith](https://github.com/Alextechgamer/nightsmith).`,
    "",
    "**This PR was opened for human review. nightsmith never merges.**",
    ""
  ];

  for (const e of input.evidence) {
    lines.push(
      `## ${e.task.id}: ${e.task.outcome}`,
      "",
      `- type: \`${e.task.type}\``,
      `- attempts: ${e.attempts}`,
      `- verify command: \`${e.task.verify}\``,
      `- verify exit code: ${e.verify.exitCode} (${e.verify.ok ? "PASS" : "FAIL"})`,
      "",
      "<details><summary>verification output</summary>",
      "",
      "```",
      truncate(e.verify.output, OUTPUT_CAP),
      "```",
      "",
      "</details>",
      ""
    );
  }

  if (input.diffStat) {
    lines.push("## Diff", "", "```", input.diffStat, "```", "");
  }

  lines.push("## Cost", "", ...costLines(input.meter, input.pricingKind), "");
  return lines.join("\n");
}

export function costLines(meter: CostMeter, kind: "api" | "subscription"): string[] {
  const tokens = meter.totalTokens();
  const total = meter.totalUSD().toFixed(4);
  const planning = meter.totalUSD("planner").toFixed(4);
  const label =
    kind === "subscription"
      ? `**$${total} API-equivalent value** (subscription quota consumed — never "$0")`
      : `**$${total}**`;
  const lines = [
    `${label} — of which planning: $${planning}`,
    `tokens: ${tokens.input.toLocaleString()} in / ${tokens.output.toLocaleString()} out / ${tokens.cache.toLocaleString()} cache-read`
  ];
  if (meter.hasEstimatedRows()) {
    lines.push("some rows are tokenizer estimates (usage parse fallback) — disclosed, never silent");
  }
  return lines;
}

function truncate(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return text.slice(0, cap) + `\n… [truncated ${text.length - cap} chars]`;
}

export interface OpenPrOptions {
  repoPath: string;
  branch: string;
  base?: string;
  title: string;
  body: string;
}

/** Open a PR via gh; returns the PR URL. */
export async function openPullRequest(opts: OpenPrOptions): Promise<string> {
  const args = [
    "pr",
    "create",
    "--head",
    opts.branch,
    "--title",
    opts.title,
    "--body",
    opts.body
  ];
  if (opts.base) args.push("--base", opts.base);
  const { stdout } = await execFileP("gh", args, {
    cwd: opts.repoPath,
    maxBuffer: 4 * 1024 * 1024
  });
  const url = stdout.trim().split("\n").pop() ?? "";
  if (!/^https:\/\//.test(url)) {
    throw new Error(`gh pr create did not return a URL: ${stdout}`);
  }
  return url;
}

/** Render the end-of-run report (also used by `nightsmith report`). */
export function buildRunReport(
  runId: string,
  report: RunReport,
  meter: CostMeter,
  pricingKind: "api" | "subscription"
): string {
  const stateCounts = new Map<string, number>();
  for (const t of report.tasks) {
    stateCounts.set(t.state, (stateCounts.get(t.state) ?? 0) + 1);
  }
  const lines = [
    `# nightsmith run report — ${runId}`,
    "",
    `halt: ${report.halt ?? "unknown"} | completed: ${report.completed}`,
    "",
    "| task | state | attempts | reason |",
    "|---|---|---|---|",
    ...report.tasks.map(
      (t) => `| ${t.id} | ${t.state} | ${t.attempts} | ${t.reason ?? ""} |`
    ),
    "",
    `states: ${[...stateCounts.entries()].map(([s, n]) => `${s}=${n}`).join(", ")}`,
    "",
    "## Ledger",
    "",
    "| task | attempt | status | in | out | cache | est | $ |",
    "|---|---|---|---|---|---|---|---|",
    ...ledgerRows(report.ledger),
    "",
    "## Cost",
    "",
    ...costLines(meter, pricingKind),
    ""
  ];
  return lines.join("\n");
}

function ledgerRows(ledger: LedgerRow[]): string[] {
  return ledger.map(
    (r) =>
      `| ${r.taskId} | ${r.attempt} | ${r.exitStatus} | ${r.usage.inputTokens} | ${r.usage.outputTokens} | ${r.usage.cacheTokens ?? 0} | ${r.usage.estimated ? "yes" : ""} | ${r.costUSD !== undefined ? r.costUSD.toFixed(4) : ""} |`
  );
}
