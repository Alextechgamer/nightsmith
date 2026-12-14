/**
 * Core shared types for nightsmith.
 *
 * Wave 1 scope: provider abstraction (Wave 0) plus the loop engine surface —
 * verifier sessions, diff inspection, task state machine, halt reasons.
 */

export type TaskType =
  | "new-behavior"
  | "preserve-behavior"
  | "bootstrap-check"
  | "gate";

export interface TaskSpec {
  id: string;
  outcome: string;
  type: TaskType;
  dependsOn: string[];
  /** Shell command whose exit code decides verification. */
  verify: string;
  /**
   * Declared writable paths for preserve-behavior tasks. The executor's diff
   * must touch only these (exact file, "dir/" prefix, or simple glob).
   */
  paths?: string[];
}

export type ExitStatus = "success" | "failure" | "error";

export interface UsageEvent {
  inputTokens: number;
  outputTokens: number;
  /** Cache-read tokens. */
  cacheTokens?: number;
  /** Cache-write (creation) tokens — priced above input rate; never drop. */
  cacheWriteTokens?: number;
  /** True when usage could not be parsed and was estimated instead. */
  estimated: boolean;
}

export interface TaskRunResult {
  transcriptRef: string;
  usage: UsageEvent;
  exitStatus: ExitStatus;
  artifacts: string[];
  /**
   * The provider's own authoritative cost figure when it reports one (e.g.
   * claude CLI total_cost_usd). Preferred over nightsmith's list-rate
   * computation, which cannot see vendor-side details like 1h-ephemeral
   * cache rates or multi-model sessions.
   */
  reportedCostUSD?: number;
}

export interface RunCtx {
  /** Absolute path of the repo the task operates on. */
  repoPath: string;
  /** 1-based attempt counter for this task. */
  attempt: number;
}

export interface PreflightResult {
  ok: boolean;
  details: string;
}

export interface PricingTable {
  kind: "api" | "subscription";
  /** $ per million tokens, keyed by "input" | "output" | "cache". */
  perMTok: Record<string, number>;
}

export interface ProviderAdapter {
  id: string;
  displayName: string;
  authMode: "cli-subscription" | "api-key";
  preflight(): Promise<PreflightResult>;
  runTask(spec: TaskSpec, ctx: RunCtx): Promise<TaskRunResult>;
  pricing(): PricingTable;
}

/**
 * Task lifecycle states.
 * - bounced: red-check contract violated pre-run; the task goes back to the
 *   planner (e.g. a new-behavior verify that passes before the task runs).
 * - blocked: a dependency did not complete, so the task never started.
 */
export type TaskState =
  | "pending"
  | "running"
  | "done"
  | "failed"
  | "bounced"
  | "blocked";

export interface TaskRecord {
  state: TaskState;
  attempts: number;
  reason?: string;
  /**
   * Hash of the task definition (outcome, type, verify, paths) and of its
   * dependencies' fingerprints when the record was written. A resumed run
   * keeps a done/bounced record only if the fingerprint still matches.
   */
  fingerprint?: string;
}

/** Why a run loop ended. */
export type HaltReason =
  | "completed"
  | "breaker"
  | "stopped"
  | "iteration-cap"
  | "cost-cap"
  | "incomplete";

/** What kind of session a ledger row belongs to. */
export type SessionCategory = "task" | "planner";

export interface LedgerRow {
  taskId: string;
  attempt: number;
  providerId: string;
  usage: UsageEvent;
  exitStatus: ExitStatus;
  timestamp: string;
  /** Session category; defaults to "task". Planner sessions are metered too. */
  category?: SessionCategory;
  /** Dollar cost (api) or API-equivalent value (subscription) for this row. */
  costUSD?: number;
  /** Reference to the session transcript backing this row (path or id). */
  transcriptRef?: string;
}

export interface RunReport {
  tasks: Array<{
    id: string;
    state: TaskState;
    attempts: number;
    reason?: string;
  }>;
  ledger: LedgerRow[];
  completed: boolean;
  halt?: HaltReason;
}

/** Result of one verification-command session. */
export interface VerifyResult {
  ok: boolean;
  exitCode: number | null;
  output: string;
  durationMs: number;
}

/**
 * Runs a verify command in a session separate from the executor, so a task
 * completes because its check passes — never because the executor says so.
 */
export interface Verifier {
  run(command: string, cwd: string): Promise<VerifyResult>;
}

/** Reports which paths the executor's work actually touched. */
export interface DiffInspector {
  changedPaths(repoPath: string): Promise<string[]>;
}
