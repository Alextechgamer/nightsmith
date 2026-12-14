import { createHash } from "node:crypto";
import type {
  DiffInspector,
  HaltReason,
  LedgerRow,
  ProviderAdapter,
  RunReport,
  TaskRecord,
  TaskSpec,
  Verifier
} from "./types.js";
import { lintPlan } from "./plan.js";
import type { KillSwitch, ProgressStore } from "./state.js";
import { CostCapExceeded, costOf, type CostMeter, type PricingFile } from "./cost.js";

export interface LoopOptions {
  /** Max attempts per task before it is marked failed (3-strikes default). */
  maxAttemptsPerTask?: number;
  /** Halt the whole run after this many consecutive failed tasks. */
  maxConsecutiveFailures?: number;
  /** Hard ceiling on total executor sessions in one run. */
  maxIterations?: number;
  repoPath?: string;
  progress?: ProgressStore;
  killSwitch?: KillSwitch;
  diffInspector?: DiffInspector;
  runId?: string;
  /** Cost meter; when set with pricing, every row is priced and cap-checked. */
  costMeter?: CostMeter;
  pricing?: PricingFile;
  /** Model id used for pricing lookups. */
  model?: string;
  /**
   * Called after each task completes and verifies (e.g. commit-per-task).
   * A throwing hook fails the task attempt — hooks are part of the contract.
   */
  afterTaskDone?: (task: TaskSpec) => Promise<void>;
  /**
   * Discards the uncommitted work of an attempt that did not land — before a
   * retry, and when a task ends failed or interrupted (including a throwing
   * afterTaskDone). Keeps every attempt isolated, so a later task can never
   * inherit, and commit, changes that never verified. A throwing hook aborts
   * the run: continuing on a tree that could not be rolled back is unsafe.
   */
  discardAttempt?: (task: TaskSpec) => Promise<void>;
}

/**
 * Wave 1 loop engine.
 *
 * Per task: red-check → executor session(s) → verifier session (separate),
 * with per-type semantics (§2.3):
 * - new-behavior: verify must FAIL pre-run (red) and PASS post-run (green).
 *   A verify that can't fail bounces the task to the planner.
 * - preserve-behavior: verify must PASS pre-run AND post-run; the diff must
 *   touch only declared paths.
 * - bootstrap-check / gate: no pre-check; verify must PASS post-run.
 *
 * Cross-cutting: 3-strikes per task, M-consecutive-failures breaker,
 * iteration cap, kill-switch checks between tasks and attempts, and
 * progress.md persistence after every state change (resumable).
 */
export class Loop {
  private readonly maxAttempts: number;
  private readonly maxConsecutive: number;
  private readonly maxIterations: number;
  private readonly repoPath: string;
  private readonly runId: string;

  constructor(
    private provider: ProviderAdapter,
    private verifier: Verifier,
    private opts: LoopOptions = {}
  ) {
    this.maxAttempts = opts.maxAttemptsPerTask ?? 3;
    this.maxConsecutive = opts.maxConsecutiveFailures ?? 2;
    this.maxIterations = opts.maxIterations ?? 25;
    this.repoPath = opts.repoPath ?? process.cwd();
    this.runId = opts.runId ?? `run-${Date.now()}`;
  }

  async run(plan: TaskSpec[]): Promise<RunReport> {
    lintPlan(plan);

    const tasks = new Map<string, TaskRecord>();
    const log: string[] = [];
    const ledger: LedgerRow[] = [];

    // Resume: adopt prior completed/bounced states only for tasks whose
    // definition (and whose dependencies' definitions) are unchanged; a
    // changed or unfingerprinted record reruns, as does anything mid-flight.
    const fingerprints = fingerprintPlan(plan);
    const prior = this.opts.progress?.load();
    if (prior) log.push(`resumed from progress (run ${prior.runId})`);
    for (const t of plan) {
      const old = prior?.tasks[t.id];
      if (old && (old.state === "done" || old.state === "bounced")) {
        if (old.fingerprint === fingerprints.get(t.id)) {
          tasks.set(t.id, { ...old });
          continue;
        }
        log.push(
          `${t.id}: definition or a dependency changed since it was ${old.state}; re-running`
        );
      }
      tasks.set(t.id, { state: "pending", attempts: 0 });
    }

    const persist = (): void => {
      this.opts.progress?.save({
        version: 1,
        runId: this.runId,
        tasks: Object.fromEntries(
          [...tasks].map(([id, rec]) => [
            id,
            { ...rec, fingerprint: fingerprints.get(id) as string }
          ])
        ),
        log
      });
    };
    persist();

    let iterations = 0;
    let consecutiveFailures = 0;
    let halt: HaltReason | undefined;

    for (const task of orderByDependencies(plan)) {
      const rec = tasks.get(task.id) as TaskRecord;
      if (rec.state === "done" || rec.state === "bounced") continue;

      if (this.opts.killSwitch?.requested()) {
        halt = "stopped";
        log.push(`kill switch: stopping before ${task.id}`);
        break;
      }
      if (iterations >= this.maxIterations) {
        halt = "iteration-cap";
        log.push(`iteration cap (${this.maxIterations}) reached before ${task.id}`);
        break;
      }

      const unmetDep = task.dependsOn.find(
        (dep) => tasks.get(dep)?.state !== "done"
      );
      if (unmetDep !== undefined) {
        tasks.set(task.id, {
          state: "blocked",
          attempts: 0,
          reason: `dependency ${unmetDep} not done`
        });
        persist();
        continue;
      }

      // --- Red check (pre-run), per task type -------------------------------
      const red = await this.redCheck(task);
      if (!red.ok) {
        const reason = red.reason ?? "red check failed";
        tasks.set(task.id, { state: "bounced", attempts: 0, reason });
        log.push(`${task.id} bounced: ${reason}`);
        persist();
        continue;
      }

      // --- Execute with retries --------------------------------------------
      tasks.set(task.id, { state: "running", attempts: 0 });
      persist();
      let done = false;
      let lastReason = "";

      for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
        // Each retry starts from the pre-task state, not the failed attempt's.
        if (attempt > 1 && this.opts.discardAttempt) {
          await this.opts.discardAttempt(task);
        }
        if (this.opts.killSwitch?.requested()) {
          halt = "stopped";
          log.push(`kill switch: stopping mid-task ${task.id}`);
          break;
        }
        if (iterations >= this.maxIterations) {
          halt = "iteration-cap";
          break;
        }
        // Check remaining spend BEFORE launching a session: recording-time
        // enforcement alone lets an exhausted ledger buy one more session.
        if (this.opts.costMeter) {
          try {
            this.opts.costMeter.assertCanSpend("task");
          } catch (err) {
            if (err instanceof CostCapExceeded) {
              halt = "cost-cap";
              log.push(`cost cap: ${err.message} (before ${task.id} attempt ${attempt})`);
              break;
            }
            throw err;
          }
        }
        iterations++;
        tasks.set(task.id, { state: "running", attempts: attempt });

        const result = await this.provider.runTask(task, {
          repoPath: this.repoPath,
          attempt
        });
        const row: LedgerRow = {
          taskId: task.id,
          attempt,
          providerId: this.provider.id,
          category: "task",
          usage: result.usage,
          exitStatus: result.exitStatus,
          timestamp: new Date().toISOString(),
          transcriptRef: result.transcriptRef
        };
        if (this.opts.pricing) {
          // Provider-reported cost is authoritative; list-rate computation is
          // the fallback (and is what "API-equivalent" reporting uses).
          row.costUSD =
            result.reportedCostUSD ??
            costOf(result.usage, this.opts.model ?? "default", this.opts.pricing);
        }
        ledger.push(row);
        if (this.opts.costMeter) {
          try {
            this.opts.costMeter.record(row);
          } catch (err) {
            if (err instanceof CostCapExceeded) {
              halt = "cost-cap";
              log.push(`cost cap: ${err.message}`);
              break;
            }
            throw err;
          }
        }

        if (result.exitStatus === "error") {
          lastReason = "executor session error";
          persist();
          continue;
        }

        // Executor claiming failure still gets verified? No — skip straight
        // to retry; the claim of success is what needs independent proof.
        if (result.exitStatus === "failure") {
          lastReason = "executor reported failure";
          persist();
          continue;
        }

        // --- Green check: separate verifier session ------------------------
        const verify = await this.verifier.run(task.verify, this.repoPath);
        if (!verify.ok) {
          lastReason = `verify failed (exit ${verify.exitCode})`;
          log.push(`${task.id} attempt ${attempt}: ${lastReason}`);
          persist();
          continue;
        }

        // --- preserve-behavior: diff must stay inside declared paths -------
        if (task.type === "preserve-behavior" && this.opts.diffInspector) {
          const changed = await this.opts.diffInspector.changedPaths(this.repoPath);
          const outside = changed.filter((p) => !pathAllowed(p, task.paths ?? []));
          if (outside.length > 0) {
            lastReason = `diff touched undeclared paths: ${outside.join(", ")}`;
            log.push(`${task.id} attempt ${attempt}: ${lastReason}`);
            persist();
            continue;
          }
        }

        done = true;
        break;
      }

      if (done && this.opts.afterTaskDone) {
        try {
          await this.opts.afterTaskDone(task);
        } catch (err) {
          done = false;
          lastReason = `afterTaskDone hook failed: ${(err as Error).message}`;
          log.push(`${task.id}: ${lastReason}`);
        }
      }

      if (!done && this.opts.discardAttempt) {
        await this.opts.discardAttempt(task);
      }

      if (halt) {
        // Preserve attempt count recorded during the interrupted task.
        const attempts = tasks.get(task.id)?.attempts ?? 0;
        tasks.set(task.id, {
          state: done ? "done" : "pending",
          attempts,
          reason: done ? undefined : "interrupted"
        } as TaskRecord);
        persist();
        break;
      }

      if (done) {
        tasks.set(task.id, {
          state: "done",
          attempts: tasks.get(task.id)?.attempts ?? 1
        });
        log.push(`${task.id} done`);
        consecutiveFailures = 0;
      } else {
        tasks.set(task.id, {
          state: "failed",
          attempts: tasks.get(task.id)?.attempts ?? this.maxAttempts,
          reason: lastReason || "exhausted retries"
        });
        log.push(`${task.id} failed: ${lastReason || "exhausted retries"}`);
        consecutiveFailures++;
        if (consecutiveFailures >= this.maxConsecutive) {
          halt = "breaker";
          log.push(`circuit breaker: ${consecutiveFailures} consecutive task failures`);
          persist();
          break;
        }
      }
      persist();
    }

    const completed = plan.every((t) => tasks.get(t.id)?.state === "done");
    if (!halt) halt = completed ? "completed" : "incomplete";
    persist();

    return {
      tasks: plan.map((t) => {
        const r = tasks.get(t.id) as TaskRecord;
        const entry: RunReport["tasks"][number] = {
          id: t.id,
          state: r.state,
          attempts: r.attempts
        };
        if (r.reason !== undefined) entry.reason = r.reason;
        return entry;
      }),
      ledger,
      completed,
      halt
    };
  }

  /** Pre-run red-check semantics per task type (§2.3). */
  private async redCheck(
    task: TaskSpec
  ): Promise<{ ok: boolean; reason?: string }> {
    if (task.type === "new-behavior") {
      const pre = await this.verifier.run(task.verify, this.repoPath);
      if (pre.ok) {
        return {
          ok: false,
          reason: "new-behavior verify passed before the task ran (not red)"
        };
      }
      return { ok: true };
    }
    if (task.type === "preserve-behavior") {
      const pre = await this.verifier.run(task.verify, this.repoPath);
      if (!pre.ok) {
        return {
          ok: false,
          reason: "preserve-behavior verify failed before the task ran (baseline broken)"
        };
      }
      return { ok: true };
    }
    // bootstrap-check and gate have no pre-condition.
    return { ok: true };
  }
}

function pathAllowed(path: string, allowed: string[]): boolean {
  return allowed.some((pattern) => {
    if (pattern.endsWith("/")) return path.startsWith(pattern);
    if (pattern.includes("*")) {
      const re = new RegExp(
        "^" +
          pattern
            .split("*")
            .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
            .join("[^/]*") +
          "$"
      );
      return re.test(path);
    }
    return path === pattern;
  });
}

/**
 * Stable fingerprint per task: a hash of everything that defines its work
 * and its check (outcome, type, verify, declared paths) plus the fingerprints
 * of its dependencies, so a change to a task also invalidates every task
 * downstream of it. Assumes lintPlan already rejected cycles.
 */
export function fingerprintPlan(plan: TaskSpec[]): Map<string, string> {
  const byId = new Map(plan.map((t) => [t.id, t]));
  const memo = new Map<string, string>();

  const fp = (id: string): string => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const task = byId.get(id);
    const definition = task
      ? {
          id: task.id,
          outcome: task.outcome,
          type: task.type,
          verify: task.verify,
          paths: [...(task.paths ?? [])].sort(),
          dependsOn: [...task.dependsOn].sort().map((dep) => [dep, fp(dep)])
        }
      : { id, missing: true };
    const digest = createHash("sha256").update(JSON.stringify(definition)).digest("hex");
    memo.set(id, digest);
    return digest;
  };

  for (const task of plan) fp(task.id);
  return memo;
}

/** Topological sort; assumes lintPlan already rejected cycles. */
export function orderByDependencies(plan: TaskSpec[]): TaskSpec[] {
  const byId = new Map(plan.map((t) => [t.id, t]));
  const visited = new Set<string>();
  const ordered: TaskSpec[] = [];

  const visit = (task: TaskSpec): void => {
    if (visited.has(task.id)) return;
    visited.add(task.id);
    for (const dep of task.dependsOn) {
      const depTask = byId.get(dep);
      if (depTask) visit(depTask);
    }
    ordered.push(task);
  };

  for (const task of plan) visit(task);
  return ordered;
}
