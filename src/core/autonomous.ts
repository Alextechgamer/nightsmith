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
  assertCleanTree,
  assertNotProtected,
  branchDiffStat,
  commitAll,
  commitsBetween,
  currentBranch,
  discardChanges,
  ensureWorkBranch,
  headCommit,
  pushBranch
} from "./gitops.js";
import {
  buildPrBody,
  openPullRequest,
  type OpenPrOptions,
  type PrEvidence
} from "./pr.js";
import { CostCapExceeded, type CostMeter, type PricingFile } from "./cost.js";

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
  /** PR opener; default is gh via openPullRequest (tests inject a stub). */
  openPr?: (opts: OpenPrOptions) => Promise<string>;
}

export interface AutonomousRunResult {
  report: RunReport;
  prUrl?: string;
  branch: string;
}

/**
 * Autonomous mode (§2.5): all safety defaults ON.
 * - Fail-closed: refuses to start without a finite positive run cap, or
 *   with that cap already spent.
 * - Refuses repos the user doesn't own (gh viewerPermission preflight).
 * - Refuses a dirty working tree: only task output may reach the PR.
 * - Dedicated run branch, never main; commit per task.
 * - Every attempt that does not verify is rolled back before anything else
 *   runs, and only commits backed by passing verify evidence are published.
 * - Output is a PR via gh. There is no merge codepath in nightsmith.
 */
export async function runAutonomous(
  opts: AutonomousRunOptions,
  plan: TaskSpec[]
): Promise<AutonomousRunResult> {
  // --- fail-closed cap check ----------------------------------------------
  // A planner-only budget sets no limit on executor sessions, so only a run
  // cap counts; and a ledger already at the cap must not launch anything.
  if (!opts.meter.hasRunCap()) {
    throw new Error(
      "autonomous mode refuses to start: no spend/API-equivalent run cap configured — set a finite positive runUSD; a planner-only cap does not bound execution (fail-closed by design)"
    );
  }
  try {
    opts.meter.assertCanSpend("task");
  } catch (err) {
    if (err instanceof CostCapExceeded) {
      throw new Error(`autonomous mode refuses to start: ${err.message}`);
    }
    throw err;
  }

  // --- ownership preflight ------------------------------------------------
  if (!opts.skipOwnershipCheck) {
    await assertRepoOwnership(opts.repoPath);
  }

  // --- clean-tree preflight ----------------------------------------------
  // Pre-existing edits would otherwise be committed with the first task.
  await assertCleanTree(opts.repoPath);

  const base = opts.baseBranch ?? (await currentBranch(opts.repoPath));
  const branch = `nightsmith/${opts.runId}`;
  await ensureWorkBranch(opts.repoPath, branch);
  await assertNotProtected(opts.repoPath);

  const evidence: PrEvidence[] = [];
  const attemptsByTask = new Map<string, number>();
  // The last commit whose work verified; every rollback returns here.
  let landedHead = await headCommit(opts.repoPath);
  // Commits this run made AND verified — the only ones allowed to publish.
  const verifiedCommits = new Set<string>();

  const loop = new Loop(opts.provider, opts.verifier, {
    ...opts.loop,
    repoPath: opts.repoPath,
    runId: opts.runId,
    costMeter: opts.meter,
    pricing: opts.pricing,
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    diffInspector: new GitDiffInspector(),
    afterTaskDone: async (task) => {
      // Commit per task; then record verify evidence for the PR body. A
      // failed post-commit verify throws, and discardAttempt then resets the
      // branch to landedHead — the unverified commit never survives.
      const committed = await commitAll(
        opts.repoPath,
        `${task.id}: ${task.outcome}\n\n[nightsmith ${opts.runId}]`
      );
      const verify: VerifyResult = await opts.verifier.run(task.verify, opts.repoPath);
      if (!verify.ok) {
        throw new Error(`post-commit verify regressed for ${task.id}`);
      }
      landedHead = await headCommit(opts.repoPath);
      if (committed) verifiedCommits.add(landedHead);
      evidence.push({
        task,
        verify,
        attempts: attemptsByTask.get(task.id) ?? 1
      });
    },
    discardAttempt: async () => {
      await discardChanges(opts.repoPath, landedHead);
    }
  });

  // Track attempts for evidence (report also carries this; hook needs it live).
  const report = await loop.run(plan);
  for (const t of report.tasks) attemptsByTask.set(t.id, t.attempts);
  for (const e of evidence) e.attempts = attemptsByTask.get(e.task.id) ?? e.attempts;

  // --- open the PR (only when at least one task landed) --------------------
  let prUrl: string | undefined;
  if (evidence.length > 0) {
    // Publish nothing that lacks evidence: every outgoing commit must be one
    // this run committed and then verified.
    const outgoing = await commitsBetween(opts.repoPath, base, branch);
    const unverified = outgoing.filter((sha) => !verifiedCommits.has(sha));
    if (unverified.length > 0) {
      throw new Error(
        `refusing to publish ${branch}: ${unverified.length} outgoing commit(s) have no verification evidence from this run: ${unverified.map((s) => s.slice(0, 10)).join(", ")}`
      );
    }
    await pushBranch(opts.repoPath, branch);
    const diffStat = await branchDiffStat(opts.repoPath, base, branch);
    const body = buildPrBody({
      runId: opts.runId,
      evidence,
      meter: opts.meter,
      pricingKind: opts.provider.pricing().kind,
      diffStat
    });
    prUrl = await (opts.openPr ?? openPullRequest)({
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
