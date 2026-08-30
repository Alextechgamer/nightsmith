import { parse as parseYaml } from "yaml";
import type { TaskSpec, TaskType } from "./types.js";

const TASK_TYPES: readonly TaskType[] = [
  "new-behavior",
  "preserve-behavior",
  "bootstrap-check",
  "gate"
];

export interface PlanLintError {
  taskId: string | null;
  message: string;
}

export class PlanLintFailure extends Error {
  constructor(readonly errors: PlanLintError[]) {
    super(
      "plan rejected by linter:\n" +
        errors.map((e) => `  - [${e.taskId ?? "plan"}] ${e.message}`).join("\n")
    );
    this.name = "PlanLintFailure";
  }
}

/**
 * Parse a plan.md file: markdown with one or more ```yaml fenced blocks, each
 * containing a list of task entries (the §2.3 format). Non-yaml prose is
 * ignored — the plan stays human-readable.
 */
export function parsePlanMarkdown(markdown: string): TaskSpec[] {
  const blocks = [...markdown.matchAll(/```ya?ml\r?\n([\s\S]*?)```/g)].map(
    (m) => m[1] ?? ""
  );
  if (blocks.length === 0) {
    throw new PlanLintFailure([
      { taskId: null, message: "no ```yaml task blocks found in plan" }
    ]);
  }

  const rawTasks: unknown[] = [];
  for (const block of blocks) {
    let parsed: unknown;
    try {
      parsed = parseYaml(block);
    } catch (err) {
      throw new PlanLintFailure([
        { taskId: null, message: `yaml parse error: ${(err as Error).message}` }
      ]);
    }
    if (parsed == null) continue;
    if (!Array.isArray(parsed)) {
      throw new PlanLintFailure([
        { taskId: null, message: "yaml block must be a list of tasks" }
      ]);
    }
    rawTasks.push(...parsed);
  }

  const tasks = rawTasks.map(normalizeTask);
  lintPlan(tasks);
  return tasks;
}

function normalizeTask(raw: unknown): TaskSpec {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const spec: TaskSpec = {
    id: typeof obj.id === "string" ? obj.id : "",
    outcome: typeof obj.outcome === "string" ? obj.outcome : "",
    type: obj.type as TaskType,
    dependsOn: Array.isArray(obj.depends_on)
      ? obj.depends_on.map(String)
      : Array.isArray(obj.dependsOn)
        ? obj.dependsOn.map(String)
        : [],
    verify: typeof obj.verify === "string" ? obj.verify : ""
  };
  if (Array.isArray(obj.paths)) spec.paths = obj.paths.map(String);
  return spec;
}

/**
 * The mechanical linter (§2.3): a plan whose tasks lack a valid type or a
 * runnable verify is rejected before any session spins up.
 */
export function lintPlan(tasks: TaskSpec[]): void {
  const errors: PlanLintError[] = [];
  if (tasks.length === 0) {
    errors.push({ taskId: null, message: "plan contains no tasks" });
  }

  const ids = new Set<string>();
  for (const t of tasks) {
    if (!t.id) {
      errors.push({ taskId: null, message: "task missing id" });
      continue;
    }
    if (ids.has(t.id)) {
      errors.push({ taskId: t.id, message: "duplicate task id" });
    }
    ids.add(t.id);

    if (!t.outcome) {
      errors.push({ taskId: t.id, message: "missing outcome" });
    }
    if (!TASK_TYPES.includes(t.type)) {
      errors.push({
        taskId: t.id,
        message: `invalid or missing type (must be one of: ${TASK_TYPES.join(", ")})`
      });
    }
    if (!t.verify || t.verify.trim() === "") {
      errors.push({ taskId: t.id, message: "missing runnable verify command" });
    }
    if (t.type === "preserve-behavior" && (!t.paths || t.paths.length === 0)) {
      errors.push({
        taskId: t.id,
        message: "preserve-behavior task must declare paths it may touch"
      });
    }
  }

  for (const t of tasks) {
    for (const dep of t.dependsOn) {
      if (!ids.has(dep)) {
        errors.push({ taskId: t.id, message: `depends on unknown task ${dep}` });
      }
    }
  }

  detectCycles(tasks, errors);

  if (errors.length > 0) throw new PlanLintFailure(errors);
}

function detectCycles(tasks: TaskSpec[], errors: PlanLintError[]): void {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const visited = new Set<string>();
  const visiting = new Set<string>();

  const visit = (id: string): boolean => {
    if (visited.has(id)) return false;
    if (visiting.has(id)) return true;
    visiting.add(id);
    const task = byId.get(id);
    if (task) {
      for (const dep of task.dependsOn) {
        if (byId.has(dep) && visit(dep)) {
          visiting.delete(id);
          return true;
        }
      }
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };

  for (const t of tasks) {
    if (visit(t.id)) {
      errors.push({ taskId: t.id, message: "dependency cycle detected" });
      return;
    }
  }
}
