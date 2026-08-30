import type {
  LedgerRow,
  ProviderAdapter,
  RunReport,
  TaskSpec,
  TaskState
} from "./types.js";

export interface RunnerOptions {
  /** Max attempts per task before it is marked failed (3-strikes default). */
  maxAttemptsPerTask?: number;
  /** Halt the whole run after this many consecutive task failures. */
  maxConsecutiveFailures?: number;
  repoPath?: string;
}

/**
 * Minimal Wave 0 runner: executes a plan of tasks in dependency order against
 * a ProviderAdapter, retries per-task up to the strike limit, and records a
 * usage ledger row for every attempt. Verification-command execution and the
 * full state machine land in Wave 1 — here the provider's exitStatus stands
 * in for the verify gate, which is exactly what FakeProvider scripts.
 */
export class Runner {
  private readonly maxAttempts: number;
  private readonly maxConsecutive: number;
  private readonly repoPath: string;

  constructor(
    private provider: ProviderAdapter,
    opts: RunnerOptions = {}
  ) {
    this.maxAttempts = opts.maxAttemptsPerTask ?? 3;
    this.maxConsecutive = opts.maxConsecutiveFailures ?? 2;
    this.repoPath = opts.repoPath ?? process.cwd();
  }

  async run(plan: TaskSpec[]): Promise<RunReport> {
    validatePlan(plan);

    const states = new Map<string, TaskState>(plan.map((t) => [t.id, "pending"]));
    const attempts = new Map<string, number>(plan.map((t) => [t.id, 0]));
    const ledger: LedgerRow[] = [];
    let consecutiveTaskFailures = 0;

    for (const task of orderByDependencies(plan)) {
      const blocked = task.dependsOn.some((dep) => states.get(dep) !== "done");
      if (blocked) {
        states.set(task.id, "failed");
        continue;
      }

      states.set(task.id, "running");
      let done = false;

      for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
        attempts.set(task.id, attempt);
        const result = await this.provider.runTask(task, {
          repoPath: this.repoPath,
          attempt
        });
        ledger.push({
          taskId: task.id,
          attempt,
          providerId: this.provider.id,
          usage: result.usage,
          exitStatus: result.exitStatus,
          timestamp: new Date().toISOString()
        });
        if (result.exitStatus === "success") {
          done = true;
          break;
        }
      }

      if (done) {
        states.set(task.id, "done");
        consecutiveTaskFailures = 0;
      } else {
        states.set(task.id, "failed");
        consecutiveTaskFailures++;
        if (consecutiveTaskFailures >= this.maxConsecutive) {
          break; // circuit breaker
        }
      }
    }

    return {
      tasks: plan.map((t) => ({
        id: t.id,
        state: states.get(t.id) ?? "pending",
        attempts: attempts.get(t.id) ?? 0
      })),
      ledger,
      completed: plan.every((t) => states.get(t.id) === "done")
    };
  }
}

export function validatePlan(plan: TaskSpec[]): void {
  const ids = new Set(plan.map((t) => t.id));
  if (ids.size !== plan.length) {
    throw new Error("plan contains duplicate task ids");
  }
  for (const task of plan) {
    if (!task.verify || task.verify.trim() === "") {
      throw new Error(`task ${task.id} has no verify command`);
    }
    for (const dep of task.dependsOn) {
      if (!ids.has(dep)) {
        throw new Error(`task ${task.id} depends on unknown task ${dep}`);
      }
    }
  }
}

/** Topological sort; throws on cycles. Stable for already-ordered plans. */
export function orderByDependencies(plan: TaskSpec[]): TaskSpec[] {
  const byId = new Map(plan.map((t) => [t.id, t]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: TaskSpec[] = [];

  const visit = (task: TaskSpec): void => {
    if (visited.has(task.id)) return;
    if (visiting.has(task.id)) {
      throw new Error(`dependency cycle involving task ${task.id}`);
    }
    visiting.add(task.id);
    for (const dep of task.dependsOn) {
      const depTask = byId.get(dep);
      if (depTask) visit(depTask);
    }
    visiting.delete(task.id);
    visited.add(task.id);
    ordered.push(task);
  };

  for (const task of plan) visit(task);
  return ordered;
}
