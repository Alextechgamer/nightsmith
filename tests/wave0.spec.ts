import { describe, expect, it } from "vitest";
import { FakeProvider, Runner, validatePlan } from "../src/index.js";
import type { TaskSpec } from "../src/index.js";

const plan: TaskSpec[] = [
  {
    id: "T1",
    outcome: "scaffold exists",
    type: "bootstrap-check",
    dependsOn: [],
    verify: "true"
  },
  {
    id: "T2",
    outcome: "feature lands (flaky: fails twice, then passes)",
    type: "new-behavior",
    dependsOn: ["T1"],
    verify: "true"
  },
  {
    id: "T3",
    outcome: "gate report clean",
    type: "gate",
    dependsOn: ["T2"],
    verify: "true"
  }
];

describe("Wave 0 exit: scripted 3-task plan on FakeProvider", () => {
  it("runs end-to-end including one task that fails twice then passes", async () => {
    const provider = new FakeProvider({
      tasks: {
        T1: { failuresBeforeSuccess: 0, transcript: "scaffolding..." },
        T2: {
          failuresBeforeSuccess: 2,
          transcript: "implementing webhook...",
          usage: { inputTokens: 2000, outputTokens: 900 }
        },
        T3: { failuresBeforeSuccess: 0, transcript: "auditing..." }
      }
    });

    const runner = new Runner(provider, { maxAttemptsPerTask: 3 });
    const report = await runner.run(plan);

    expect(report.completed).toBe(true);
    expect(report.tasks).toEqual([
      { id: "T1", state: "done", attempts: 1 },
      { id: "T2", state: "done", attempts: 3 },
      { id: "T3", state: "done", attempts: 1 }
    ]);

    // Ledger has a row per attempt: 1 + 3 + 1.
    expect(report.ledger).toHaveLength(5);
    const t2Rows = report.ledger.filter((r) => r.taskId === "T2");
    expect(t2Rows.map((r) => r.exitStatus)).toEqual([
      "failure",
      "failure",
      "success"
    ]);
    // Usage is metered on failed attempts too — honest accounting.
    for (const row of t2Rows) {
      expect(row.usage.inputTokens).toBe(2000);
      expect(row.usage.estimated).toBe(false);
    }
  });

  it("3-strikes: marks the task failed and trips the breaker path", async () => {
    const provider = new FakeProvider({
      tasks: {
        T1: { failuresBeforeSuccess: 0, transcript: "ok" },
        T2: { failuresBeforeSuccess: 99, transcript: "hopeless" },
        T3: { failuresBeforeSuccess: 0, transcript: "never reached cleanly" }
      }
    });

    const runner = new Runner(provider, {
      maxAttemptsPerTask: 3,
      maxConsecutiveFailures: 1
    });
    const report = await runner.run(plan);

    expect(report.completed).toBe(false);
    expect(report.tasks[1]).toEqual({ id: "T2", state: "failed", attempts: 3 });
    // Breaker tripped after T2 -> T3 never ran.
    expect(report.tasks[2]?.attempts).toBe(0);
  });

  it("estimated usage is surfaced, never hidden", async () => {
    const provider = new FakeProvider({
      tasks: {
        T1: {
          failuresBeforeSuccess: 0,
          transcript: "usage parse failed",
          estimatedUsage: true
        }
      }
    });
    const runner = new Runner(provider);
    const report = await runner.run([plan[0]!]);
    expect(report.ledger[0]?.usage.estimated).toBe(true);
  });
});

describe("plan validation", () => {
  it("rejects tasks without a verify command", () => {
    expect(() =>
      validatePlan([
        { id: "T1", outcome: "x", type: "new-behavior", dependsOn: [], verify: " " }
      ])
    ).toThrow(/no verify command/);
  });

  it("rejects unknown dependencies", () => {
    expect(() =>
      validatePlan([
        { id: "T1", outcome: "x", type: "new-behavior", dependsOn: ["T9"], verify: "true" }
      ])
    ).toThrow(/unknown task/);
  });
});
