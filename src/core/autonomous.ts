import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  ProviderAdapter,
  RunReport,
  TaskSpec,
  Verifier,
  VerifyResult
} from "./types.js";
import { Loop, type LoopOptions } from "./loop.js";
import {
  GitDiffInspector,
  assertNotProtected,
  branchDiffStat,
  commitAll,
  currentBranch,
  ensureWorkBranch,
  pushBranch
} from "./gitops.js";
import { buildPrBody, openPullRequest, type PrEvidence } from "./pr.js";
import type { CostMeter, PricingFile } from "./cost.js";

const execFileP = promisify(execFile);

export interface AutonomousRunOptions {
  repoPath: string;
  runId: string;
  provider: ProviderAdapter;
  verifier: Verifier;
  meter: CostMeter;
  /** Pricing table for ledger rows; REQUIRED so cost lines are never $0. */
  pricing: PricingFile;
  /** Model id for pricing lookups. */
  model?: string;
  loop?: Omit<
    LoopOptions,
    "repoPath" | "runId" | "costMeter" | "diffInspector" | "afterTaskDone" | "pricing" | "model"
  >;
  /** Base branch PRs target; default: branch HEAD was on at start. */
  baseBranch?: string;
  prTitle?: string;
  /** Skip the gh-ownership preflight (tests only). */
  skipOwnershipCheck?: boolean;
}

export interface AutonomousRunResult {
  report: RunReport;
  prUrl?: string;
  branch: string;
}

/**
 * Autonomous mode (§2.5): all safety defaults ON.
 * - Fail-closed: refuses to start without a configured spend cap.
 * - Refuses repos the user doesn't own (gh viewerPermission preflight).
 * - Dedicated run branch, never main; commit per task.
 * - Output is a PR via gh. There is no merge codepath in nightsmith.
 */
export async function runAutonomous(
  opts: AutonomousRunOptions,
  plan: TaskSpec[]
): Promise<AutonomousRunResult> {
  // --- fail-closed cap check ----------------------------------------------
  if (!opts.meter.hasCaps()) {
    throw new Error(
      "autonomous mode refuses to start: no spend/API-equivalent cap configured (fail-closed by design)"
    );
  }

  // --- ownership preflight ------------------------------------------------
  if (!opts.skipOwnershipCheck) {
    await assertRepoOwnership(opts.repoPath);
  }

  const base = opts.baseBranch ?? (await currentBranch(opts.repoPath));
  const branch = `nightsmith/${opts.runId}`;
  await ensureWorkBranch(opts.repoPath, branch);
  await assertNotProtected(opts.repoPath);

  const evidence: PrEvidence[] = [];
  const attemptsByTask = new Map<string, number>();

  const loop = new Loop(opts.provider, opts.verifier, {
    ...opts.loop,
    repoPath: opts.repoPath,
    runId: opts.runId,
    costMeter: opts.meter,
    pricing: opts.pricing,
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    diffInspector: new GitDiffInspector(),
    afterTaskDone: async (task) => {
      // Commit per task; then record verify evidence for the PR body.
      await commitAll(opts.repoPath, `${task.id}: ${task.outcome}\n\n[nightsmith ${opts.runId}]`);
      const verify: VerifyResult = await opts.verifier.run(task.verify, opts.repoPath);
      if (!verify.ok) {
        throw new Error(`post-commit verify regressed for ${task.id}`);
      }
      evidence.push({
        task,
        verify,
        attempts: attemptsByTask.get(task.id) ?? 1
      });
    }
  });

  // Track attempts for evidence (report also carries this; hook needs it live).
  const report = await loop.run(plan);
  for (const t of report.tasks) attemptsByTask.set(t.id, t.attempts);
  for (const e of evidence) e.attempts = attemptsByTask.get(e.task.id) ?? e.attempts;

  // --- open the PR (only when at least one task landed) --------------------
  let prUrl: string | undefined;
  if (evidence.length > 0) {
    await pushBranch(opts.repoPath, branch);
    const diffStat = await branchDiffStat(opts.repoPath, base, branch);
    const body = buildPrBody({
      runId: opts.runId,
      evidence,
      meter: opts.meter,
      pricingKind: opts.provider.pricing().kind,
      diffStat
    });
    prUrl = await openPullRequest({
      repoPath: opts.repoPath,
      branch,
      base,
      title:
        opts.prTitle ??
        `nightsmith: ${evidence.length} verified task${evidence.length === 1 ? "" : "s"} (${opts.runId})`,
      body
    });
  }

  const result: AutonomousRunResult = { report, branch };
  if (prUrl !== undefined) result.prUrl = prUrl;
  return result;
}

/** Preflight: the authenticated gh user must have admin/write on origin. */
export async function assertRepoOwnership(repoPath: string): Promise<void> {
  let permission = "";
  try {
    const { stdout } = await execFileP(
      "gh",
      ["repo", "view", "--json", "viewerPermission", "-q", ".viewerPermission"],
      { cwd: repoPath }
    );
    permission = stdout.trim();
  } catch (err) {
    throw new Error(
      `ownership preflight failed (is origin a GitHub repo and gh logged in?): ${(err as Error).message}`
    );
  }
  if (permission !== "ADMIN" && permission !== "WRITE") {
    throw new Error(
      `autonomous mode refuses to run: viewer permission on origin is '${permission || "NONE"}' (need WRITE or ADMIN — run against your own repos only)`
    );
  }
}
