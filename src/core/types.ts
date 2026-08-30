/**
 * Core shared types for nightsmith.
 *
 * Wave 0 scope: enough surface for the provider abstraction and a minimal
 * task runner driven by FakeProvider. Wave 1 expands the state machine.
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
}

export type ExitStatus = "success" | "failure" | "error";

export interface UsageEvent {
  inputTokens: number;
  outputTokens: number;
  cacheTokens?: number;
  /** True when usage could not be parsed and was estimated instead. */
  estimated: boolean;
}

export interface TaskRunResult {
  transcriptRef: string;
  usage: UsageEvent;
  exitStatus: ExitStatus;
  artifacts: string[];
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

export interface LedgerRow {
  taskId: string;
  attempt: number;
  providerId: string;
  usage: UsageEvent;
  exitStatus: ExitStatus;
  timestamp: string;
}

export type TaskState = "pending" | "running" | "done" | "failed";

export interface RunReport {
  tasks: Array<{
    id: string;
    state: TaskState;
    attempts: number;
  }>;
  ledger: LedgerRow[];
  completed: boolean;
}
