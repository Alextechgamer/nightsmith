import type {
  PreflightResult,
  PricingTable,
  ProviderAdapter,
  RunCtx,
  TaskRunResult,
  TaskSpec
} from "../core/types.js";

/**
 * A scripted behavior for one task id in a FakeProvider scenario.
 */
export interface FakeTaskScript {
  /** How many times this task fails before succeeding. 0 = passes first try. */
  failuresBeforeSuccess: number;
  /** Scripted transcript text recorded per attempt. */
  transcript: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheTokens?: number;
  };
  /** When true, usage is reported as estimated (parse-failure path). */
  estimatedUsage?: boolean;
}

export interface FakeScenario {
  tasks: Record<string, FakeTaskScript>;
}

/**
 * FakeProvider replays scripted transcripts and usage, and can fail N times
 * on command. It exists to prove the ProviderAdapter abstraction in tests
 * before any real provider ships.
 */
export class FakeProvider implements ProviderAdapter {
  readonly id = "fake";
  readonly displayName = "Fake Provider (test double)";
  readonly authMode = "api-key" as const;

  private attempts = new Map<string, number>();
  readonly transcripts: Array<{ taskId: string; attempt: number; text: string }> = [];

  constructor(private scenario: FakeScenario) {}

  preflight(): Promise<PreflightResult> {
    return Promise.resolve({ ok: true, details: "fake provider always ready" });
  }

  runTask(spec: TaskSpec, ctx: RunCtx): Promise<TaskRunResult> {
    const script = this.scenario.tasks[spec.id];
    if (!script) {
      return Promise.resolve({
        transcriptRef: `fake:${spec.id}:unscripted`,
        usage: { inputTokens: 0, outputTokens: 0, estimated: true },
        exitStatus: "error",
        artifacts: []
      });
    }

    const attempt = (this.attempts.get(spec.id) ?? 0) + 1;
    this.attempts.set(spec.id, attempt);
    this.transcripts.push({ taskId: spec.id, attempt, text: script.transcript });

    const succeeds = attempt > script.failuresBeforeSuccess;
    const usage = script.usage ?? { inputTokens: 1000, outputTokens: 500 };

    return Promise.resolve({
      transcriptRef: `fake:${spec.id}:attempt-${ctx.attempt}`,
      usage: { ...usage, estimated: script.estimatedUsage ?? false },
      exitStatus: succeeds ? "success" : "failure",
      artifacts: succeeds ? [`fake-artifact-${spec.id}`] : []
    });
  }

  pricing(): PricingTable {
    return { kind: "api", perMTok: { input: 3, output: 15 } };
  }
}
