import type { TaskSpec, UsageEvent } from "./types.js";
import type { RepoAnalysis } from "./analyze.js";
import { renderAnalysis } from "./analyze.js";
import { parsePlanMarkdown, PlanLintFailure } from "./plan.js";
import { CostCapExceeded, type CostMeter, type PricingFile, costOf } from "./cost.js";
import { renderPacksForPrompt, type SkillPack } from "./skills.js";

/**
 * A planning backend: one metered LLM session that turns a prompt into text.
 * The Claude implementation reuses the headless CLI; FakePlannerBackend
 * scripts responses in tests.
 */
export interface PlannerBackend {
  id: string;
  generate(prompt: string): Promise<{
    text: string;
    usage: UsageEvent;
    reportedCostUSD?: number;
  }>;
}

export interface PlannerOptions {
  /** Max planning sessions (iterations) before giving up. */
  maxIterations?: number;
  costMeter?: CostMeter;
  pricing?: PricingFile;
  model?: string;
  /** Skill packs; planner packs are injected into the planning prompt. */
  skillPacks?: SkillPack[];
}

export interface PlanResult {
  tasks: TaskSpec[];
  /** The generated plan.md content (approved artifact). */
  planMarkdown: string;
  iterations: number;
  /** True when the planner was halted by its own cost cap. */
  halted: boolean;
  haltReason?: string;
}

/**
 * The planner is a task in the ledger like any other (§2.4): its sessions
 * are metered under category "planner", it has its own iteration cap and its
 * own (smaller) spend cap, and lint failures are fed back for bounded
 * self-correction — never unbounded thrash.
 */
export class Planner {
  private readonly maxIterations: number;

  constructor(
    private backend: PlannerBackend,
    private opts: PlannerOptions = {}
  ) {
    this.maxIterations = opts.maxIterations ?? 3;
  }

  async plan(analysis: RepoAnalysis, goal: string): Promise<PlanResult> {
    let lastErrors: string | null = null;
    let iterations = 0;

    while (iterations < this.maxIterations) {
      // Check remaining planner/run spend BEFORE launching a session.
      if (this.opts.costMeter) {
        try {
          this.opts.costMeter.assertCanSpend("planner");
        } catch (err) {
          if (err instanceof CostCapExceeded) {
            return {
              tasks: [],
              planMarkdown: "",
              iterations,
              halted: true,
              haltReason: `planner cost cap: ${err.message}`
            };
          }
          throw err;
        }
      }
      iterations++;
      const prompt = buildPlannerPrompt(analysis, goal, lastErrors, this.opts.skillPacks);
      const result = await this.backend.generate(prompt);

      // Meter the session BEFORE using its output — planning is never free.
      if (this.opts.costMeter) {
        const usage = result.usage;
        const cost =
          result.reportedCostUSD ??
          (this.opts.pricing
            ? costOf(usage, this.opts.model ?? "default", this.opts.pricing)
            : undefined);
        try {
          const row = {
            taskId: `PLAN-${iterations}`,
            attempt: iterations,
            providerId: this.backend.id,
            category: "planner" as const,
            usage,
            exitStatus: "success" as const,
            timestamp: new Date().toISOString()
          };
          this.opts.costMeter.record(cost !== undefined ? { ...row, costUSD: cost } : row);
        } catch (err) {
          if (err instanceof CostCapExceeded) {
            return {
              tasks: [],
              planMarkdown: "",
              iterations,
              halted: true,
              haltReason: `planner cost cap: ${err.message}`
            };
          }
          throw err;
        }
      }

      try {
        const tasks = parsePlanMarkdown(result.text);
        enforceBootstrapRule(tasks, analysis);
        return {
          tasks,
          planMarkdown: result.text,
          iterations,
          halted: false
        };
      } catch (err) {
        if (err instanceof PlanLintFailure || err instanceof BootstrapRuleViolation) {
          lastErrors = (err as Error).message;
          continue; // feed lint errors back into the next iteration
        }
        throw err;
      }
    }

    return {
      tasks: [],
      planMarkdown: "",
      iterations,
      halted: true,
      haltReason: `planner exhausted ${this.maxIterations} iterations without producing a lintable plan; last errors:\n${lastErrors ?? "none"}`
    };
  }
}

export class BootstrapRuleViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BootstrapRuleViolation";
  }
}

/**
 * §2.3 bootstrap rule: on repos with no test infra, the plan MUST start with
 * a bootstrap-check task, and every non-bootstrap task must depend on one
 * (directly or transitively) so no feature task unlocks before a check exists.
 */
export function enforceBootstrapRule(tasks: TaskSpec[], analysis: RepoAnalysis): void {
  if (analysis.hasTestInfra) return;
  const bootstrapIds = new Set(
    tasks.filter((t) => t.type === "bootstrap-check").map((t) => t.id)
  );
  if (bootstrapIds.size === 0) {
    throw new BootstrapRuleViolation(
      "repo has no test infrastructure: the plan must include a bootstrap-check task (smoke test / build / lint) before any feature task"
    );
  }
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const reachesBootstrap = new Map<string, boolean>();
  const check = (id: string, seen: Set<string>): boolean => {
    if (bootstrapIds.has(id)) return true;
    if (reachesBootstrap.has(id)) return reachesBootstrap.get(id) as boolean;
    if (seen.has(id)) return false;
    seen.add(id);
    const t = byId.get(id);
    const ok = t ? t.dependsOn.some((d) => check(d, seen)) : false;
    reachesBootstrap.set(id, ok);
    return ok;
  };
  for (const t of tasks) {
    if (t.type === "bootstrap-check") continue;
    if (!check(t.id, new Set())) {
      throw new BootstrapRuleViolation(
        `task ${t.id} does not depend (even transitively) on a bootstrap-check task; feature tasks must not unlock before test infrastructure exists`
      );
    }
  }
}

export function buildPlannerPrompt(
  analysis: RepoAnalysis,
  goal: string,
  previousErrors: string | null,
  skillPacks?: SkillPack[]
): string {
  const packSection = skillPacks?.length
    ? renderPacksForPrompt(skillPacks, "planner")
    : "";
  const lines = [
    "You are the nightsmith planner. Produce a plan.md for the repository",
    "described below: a short prose intro, then ONE fenced ```yaml block",
    "containing a list of tasks.",
    "",
    "Each task MUST have exactly these fields:",
    "  id (T1, T2, ...), outcome (one observable result), type, depends_on,",
    "  verify (a shell command that exits 0 on success), and for",
    "  preserve-behavior tasks additionally paths (list of files/dirs the",
    "  executor may modify).",
    "",
    "type semantics (choose correctly):",
    "  - new-behavior: verify FAILS today and passes after the task.",
    "  - preserve-behavior: refactor; verify passes today and must still pass.",
    "  - bootstrap-check: creates a runnable check where none exists.",
    "  - gate: final audit task whose verify checks the report artifact.",
    "",
    "Rules:",
    "  - 3-7 tasks, each small enough for one fresh agent session.",
    "  - Every verify must be runnable in this repo as-is.",
    "  - If the repo has NO test infrastructure, the FIRST task must be a",
    "    bootstrap-check and all other tasks must depend on it.",
    "  - Output the yaml block and nothing but valid yaml inside it.",
    "",
    `User goal: ${goal}`,
    "",
    "=== repository analysis ===",
    renderAnalysis(analysis)
  ];
  if (packSection) {
    lines.splice(lines.indexOf(`User goal: ${goal}`), 0, packSection, "");
  }
  if (previousErrors) {
    lines.push(
      "",
      "=== your previous plan was rejected by the linter — fix these ===",
      previousErrors
    );
  }
  return lines.join("\n");
}
