import { describe, expect, it } from "vitest";
import { FakeProvider, FakeVerifier, Loop } from "../src/index.js";
import type { TaskSpec } from "../src/index.js";

/**
 * Wave 0 exit test, ported to the Wave 1 Loop engine: a scripted 3-task plan
 * runs end-to-end on FakeProvider, including one task that fails twice then
 * passes.
 */

const plan: TaskSpec[] = [
  {
    id: "T1",
    outcome: "scaffold exists",
    type: "bootstrap-check",
    dependsOn: [],
    verify: "check-t1"
  },
  {
    id: "T2",
    outcome: "feature lands (flaky: fails twice, then passes)",
    type: "new-behavior",
    dependsOn: ["T1"],
    verify: "check-t2"
  },
  {
    id: "T3",
    outcome: "gate report clean",
    type: "gate",
    dependsOn: ["T2"],
    verify: "check-t3"
  }
];

function greenVerifier(): FakeVerifier {
  const v = new FakeVerifier();
  // T2 is new-behavior: red check must see a failing verify first, then green.
  v.script("check-t2", [false, true]);
  return v;
}

describe("Wave 0 exit (on Loop): scripted 3-task plan on FakeProvider", () => {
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

    const loop = new Loop(provider, greenVerifier(), { maxAttemptsPerTask: 3 });
    const report = await loop.run(plan);

    expect(report.completed).toBe(true);
    expect(report.halt).toBe("completed");
    expect(report.tasks).toEqual([
      { id: "T1", state: "done", attempts: 1 },
      { id: "T2", state: "done", attempts: 3 },
      { id: "T3", state: "done", attempts: 1 }
    ]);

    // Ledger has a row per attempt: 1 + 3 + 1. Failed attempts are metered.
    expect(report.ledger).toHaveLength(5);
    const t2Rows = report.ledger.filter((r) => r.taskId === "T2");
    expect(t2Rows.map((r) => r.exitStatus)).toEqual([
      "failure",
      "failure",
      "success"
    ]);
    for (const row of t2Rows) {
      expect(row.usage.inputTokens).toBe(2000);
      expect(row.usage.estimated).toBe(false);
    }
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
    const loop = new Loop(provider, new FakeVerifier());
    const report = await loop.run([plan[0]!]);
    expect(report.ledger[0]?.usage.estimated).toBe(true);
  });
});
