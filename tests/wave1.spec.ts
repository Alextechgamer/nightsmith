import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FakeProvider,
  FakeVerifier,
  KillSwitch,
  Loop,
  PlanLintFailure,
  ProgressStore,
  ShellVerifier,
  lintPlan,
  parsePlanMarkdown
} from "../src/index.js";
import type { DiffInspector, TaskSpec } from "../src/index.js";

const mk = (over: Partial<TaskSpec> & { id: string }): TaskSpec => ({
  outcome: `outcome for ${over.id}`,
  type: "bootstrap-check",
  dependsOn: [],
  verify: `check-${over.id}`,
  ...over
});

const passingProvider = (ids: string[]): FakeProvider =>
  new FakeProvider({
    tasks: Object.fromEntries(
      ids.map((id) => [id, { failuresBeforeSuccess: 0, transcript: `${id} ok` }])
    )
  });

// ---------------------------------------------------------------------------
// plan.md parsing + linting
// ---------------------------------------------------------------------------

describe("plan.md parser + linter", () => {
  it("parses tasks out of yaml blocks in markdown", () => {
    const md = [
      "# My plan",
      "",
      "Some prose.",
      "",
      "```yaml",
      "- id: T1",
      '  outcome: "POST /webhook validates signatures"',
      "  type: new-behavior",
      "  depends_on: []",
      '  verify: "pnpm vitest run tests/webhook.spec.ts"',
      "```",
      "",
      "More prose.",
      "",
      "```yaml",
      "- id: T2",
      '  outcome: "gate"',
      "  type: gate",
      "  depends_on: [T1]",
      '  verify: "test -f report.md"',
      "```"
    ].join("\n");

    const tasks = parsePlanMarkdown(md);
    expect(tasks).toHaveLength(2);
    expect(tasks[0]?.id).toBe("T1");
    expect(tasks[0]?.type).toBe("new-behavior");
    expect(tasks[1]?.dependsOn).toEqual(["T1"]);
  });

  it("rejects a plan with a missing/invalid type", () => {
    const md = [
      "```yaml",
      "- id: T1",
      "  outcome: x",
      "  type: vibes",
      "  verify: 'true'",
      "```"
    ].join("\n");
    expect(() => parsePlanMarkdown(md)).toThrow(PlanLintFailure);
    expect(() => parsePlanMarkdown(md)).toThrow(/invalid or missing type/);
  });

  it("rejects a plan with no runnable verify", () => {
    expect(() => lintPlan([mk({ id: "T1", verify: "  " })])).toThrow(
      /missing runnable verify/
    );
  });

  it("rejects unknown dependencies and cycles", () => {
    expect(() => lintPlan([mk({ id: "T1", dependsOn: ["T9"] })])).toThrow(
      /unknown task/
    );
    expect(() =>
      lintPlan([
        mk({ id: "T1", dependsOn: ["T2"] }),
        mk({ id: "T2", dependsOn: ["T1"] })
      ])
    ).toThrow(/cycle/);
  });

  it("rejects preserve-behavior tasks without declared paths", () => {
    expect(() =>
      lintPlan([mk({ id: "T1", type: "preserve-behavior" })])
    ).toThrow(/must declare paths/);
  });

  it("rejects duplicate ids and empty plans", () => {
    expect(() => lintPlan([mk({ id: "T1" }), mk({ id: "T1" })])).toThrow(
      /duplicate/
    );
    expect(() => lintPlan([])).toThrow(/no tasks/);
  });
});

// ---------------------------------------------------------------------------
// red-check semantics, one path per task type
// ---------------------------------------------------------------------------

describe("red-check semantics by task type", () => {
  it("new-behavior: bounces when verify passes before the task runs", async () => {
    const verifier = new FakeVerifier(); // fallback pass = not red
    const loop = new Loop(passingProvider(["T1"]), verifier);
    const report = await loop.run([mk({ id: "T1", type: "new-behavior" })]);
    expect(report.tasks[0]?.state).toBe("bounced");
    expect(report.tasks[0]?.reason).toMatch(/not red/);
    expect(report.ledger).toHaveLength(0); // no executor session spent
  });

  it("new-behavior: red then green completes", async () => {
    const verifier = new FakeVerifier();
    verifier.script("check-T1", [false, true]);
    const loop = new Loop(passingProvider(["T1"]), verifier);
    const report = await loop.run([mk({ id: "T1", type: "new-behavior" })]);
    expect(report.tasks[0]?.state).toBe("done");
  });

  it("preserve-behavior: bounces when the baseline is already broken", async () => {
    const verifier = new FakeVerifier();
    verifier.script("check-T1", [false]);
    const loop = new Loop(passingProvider(["T1"]), verifier);
    const report = await loop.run([
      mk({ id: "T1", type: "preserve-behavior", paths: ["src/"] })
    ]);
    expect(report.tasks[0]?.state).toBe("bounced");
    expect(report.tasks[0]?.reason).toMatch(/baseline broken/);
  });

  it("preserve-behavior: pass before and after, diff inside declared paths", async () => {
    const verifier = new FakeVerifier(); // passes pre and post
    const diff: DiffInspector = {
      changedPaths: () => Promise.resolve(["src/core/loop.ts"])
    };
    const loop = new Loop(passingProvider(["T1"]), verifier, {
      diffInspector: diff
    });
    const report = await loop.run([
      mk({ id: "T1", type: "preserve-behavior", paths: ["src/"] })
    ]);
    expect(report.tasks[0]?.state).toBe("done");
  });

  it("preserve-behavior: fails when the diff escapes declared paths", async () => {
    const verifier = new FakeVerifier();
    const diff: DiffInspector = {
      changedPaths: () => Promise.resolve(["src/ok.ts", ".github/workflows/ci.yml"])
    };
    const loop = new Loop(passingProvider(["T1"]), verifier, {
      diffInspector: diff,
      maxAttemptsPerTask: 1
    });
    const report = await loop.run([
      mk({ id: "T1", type: "preserve-behavior", paths: ["src/"] })
    ]);
    expect(report.tasks[0]?.state).toBe("failed");
    expect(report.tasks[0]?.reason).toMatch(/undeclared paths/);
  });

  it("bootstrap-check: no pre-condition, gated on post verify", async () => {
    const verifier = new FakeVerifier();
    verifier.script("check-T1", [true]);
    const loop = new Loop(passingProvider(["T1"]), verifier);
    const report = await loop.run([mk({ id: "T1", type: "bootstrap-check" })]);
    expect(report.tasks[0]?.state).toBe("done");
  });

  it("gate: no pre-condition, gated on post verify", async () => {
    const verifier = new FakeVerifier();
    verifier.script("check-T1", [true]);
    const loop = new Loop(passingProvider(["T1"]), verifier);
    const report = await loop.run([mk({ id: "T1", type: "gate" })]);
    expect(report.tasks[0]?.state).toBe("done");
  });
});

// ---------------------------------------------------------------------------
// verify gating: executor success is not enough
// ---------------------------------------------------------------------------

describe("verify gating", () => {
  it("executor success + failing verify = task failed (verification theater blocked)", async () => {
    const verifier = new FakeVerifier();
    verifier.script("check-T1", [false]); // gate stays red forever
    const loop = new Loop(passingProvider(["T1"]), verifier, {
      maxAttemptsPerTask: 2
    });
    const report = await loop.run([mk({ id: "T1" })]);
    expect(report.tasks[0]?.state).toBe("failed");
    expect(report.tasks[0]?.reason).toMatch(/verify failed/);
    // Executor sessions were spent and metered even though verify failed.
    expect(report.ledger).toHaveLength(2);
  });

  it("verifier runs in a separate session from the executor (call log proves it)", async () => {
    const verifier = new FakeVerifier();
    verifier.script("check-T1", [true]);
    const loop = new Loop(passingProvider(["T1"]), verifier, {
      repoPath: "/tmp/repo-x"
    });
    await loop.run([mk({ id: "T1" })]);
    expect(verifier.calls).toEqual([{ command: "check-T1", cwd: "/tmp/repo-x" }]);
  });
});

// ---------------------------------------------------------------------------
// retries, breaker, dependency blocking
// ---------------------------------------------------------------------------

describe("retries and circuit breakers", () => {
  it("3-strikes: task marked failed after max attempts", async () => {
    const provider = new FakeProvider({
      tasks: { T1: { failuresBeforeSuccess: 99, transcript: "hopeless" } }
    });
    const loop = new Loop(provider, new FakeVerifier(), {
      maxAttemptsPerTask: 3,
      maxConsecutiveFailures: 5
    });
    const report = await loop.run([mk({ id: "T1" })]);
    expect(report.tasks[0]).toMatchObject({ state: "failed", attempts: 3 });
  });

  it("M-consecutive-failures breaker halts the run", async () => {
    const provider = new FakeProvider({
      tasks: {
        T1: { failuresBeforeSuccess: 99, transcript: "bad" },
        T2: { failuresBeforeSuccess: 99, transcript: "bad" },
        T3: { failuresBeforeSuccess: 0, transcript: "never reached" }
      }
    });
    const loop = new Loop(provider, new FakeVerifier(), {
      maxAttemptsPerTask: 1,
      maxConsecutiveFailures: 2
    });
    const report = await loop.run([mk({ id: "T1" }), mk({ id: "T2" }), mk({ id: "T3" })]);
    expect(report.halt).toBe("breaker");
    expect(report.tasks[2]?.attempts).toBe(0); // T3 never started
  });

  it("iteration cap halts the run", async () => {
    const provider = new FakeProvider({
      tasks: {
        T1: { failuresBeforeSuccess: 99, transcript: "spin" },
        T2: { failuresBeforeSuccess: 0, transcript: "never" }
      }
    });
    const loop = new Loop(provider, new FakeVerifier(), {
      maxAttemptsPerTask: 10,
      maxConsecutiveFailures: 10,
      maxIterations: 4
    });
    const report = await loop.run([mk({ id: "T1" }), mk({ id: "T2" })]);
    expect(report.halt).toBe("iteration-cap");
    expect(report.ledger).toHaveLength(4);
  });

  it("tasks with unmet dependencies are blocked, not run", async () => {
    const provider = new FakeProvider({
      tasks: {
        T1: { failuresBeforeSuccess: 99, transcript: "fails" },
        T2: { failuresBeforeSuccess: 0, transcript: "blocked" }
      }
    });
    const loop = new Loop(provider, new FakeVerifier(), {
      maxAttemptsPerTask: 1,
      maxConsecutiveFailures: 5
    });
    const report = await loop.run([
      mk({ id: "T1" }),
      mk({ id: "T2", dependsOn: ["T1"] })
    ]);
    expect(report.tasks[1]?.state).toBe("blocked");
    expect(report.tasks[1]?.reason).toMatch(/dependency T1/);
  });
});

// ---------------------------------------------------------------------------
// kill switch
// ---------------------------------------------------------------------------

describe("kill switch", () => {
  it("stops the run between tasks when the sentinel appears", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ns-kill-"));
    const kill = new KillSwitch(dir, "run1");

    // Trigger the switch after T1's executor session completes.
    const provider = new (class extends FakeProvider {
      override async runTask(
        ...args: Parameters<FakeProvider["runTask"]>
      ): ReturnType<FakeProvider["runTask"]> {
        const result = await super.runTask(...args);
        kill.trigger();
        return result;
      }
    })({
      tasks: {
        T1: { failuresBeforeSuccess: 0, transcript: "ok" },
        T2: { failuresBeforeSuccess: 0, transcript: "should not run" }
      }
    });

    const loop = new Loop(provider, new FakeVerifier(), { killSwitch: kill });
    const report = await loop.run([mk({ id: "T1" }), mk({ id: "T2" })]);

    expect(report.halt).toBe("stopped");
    expect(report.tasks[0]?.state).toBe("done");
    expect(report.tasks[1]?.state).toBe("pending"); // untouched, resumable
    expect(report.ledger).toHaveLength(1);
  });

  it("trigger/clear round-trips via the sentinel file", () => {
    const dir = mkdtempSync(join(tmpdir(), "ns-kill-"));
    const kill = new KillSwitch(dir, "run2");
    expect(kill.requested()).toBe(false);
    kill.trigger();
    expect(kill.requested()).toBe(true);
    kill.clear();
    expect(kill.requested()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// resumability + corrupted progress.md
// ---------------------------------------------------------------------------

describe("resumability", () => {
  it("a second run skips tasks already done in progress.md", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ns-resume-"));
    const progress = new ProgressStore(join(dir, "progress.md"));
    const planTasks = [mk({ id: "T1" }), mk({ id: "T2", dependsOn: ["T1"] })];

    // Run 1: T1 succeeds, T2 fails.
    const p1 = new FakeProvider({
      tasks: {
        T1: { failuresBeforeSuccess: 0, transcript: "ok" },
        T2: { failuresBeforeSuccess: 99, transcript: "flaky infra" }
      }
    });
    const r1 = await new Loop(p1, new FakeVerifier(), {
      progress,
      maxAttemptsPerTask: 1,
      maxConsecutiveFailures: 5
    }).run(planTasks);
    expect(r1.tasks).toMatchObject([
      { id: "T1", state: "done" },
      { id: "T2", state: "failed" }
    ]);

    // Run 2: infra fixed; T1 must NOT re-run (its scenario would now fail).
    const p2 = new FakeProvider({
      tasks: {
        T1: { failuresBeforeSuccess: 99, transcript: "would fail if re-run" },
        T2: { failuresBeforeSuccess: 0, transcript: "fixed" }
      }
    });
    const r2 = await new Loop(p2, new FakeVerifier(), { progress }).run(planTasks);
    expect(r2.completed).toBe(true);
    expect(r2.ledger).toHaveLength(1); // only T2 spent a session
    expect(r2.ledger[0]?.taskId).toBe("T2");
  });

  it("corrupting progress.md mid-run still resumes correctly (fresh start)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ns-corrupt-"));
    const path = join(dir, "progress.md");
    const progress = new ProgressStore(path);
    const planTasks = [mk({ id: "T1" })];

    await new Loop(passingProvider(["T1"]), new FakeVerifier(), {
      progress
    }).run(planTasks);
    expect(progress.load()?.tasks.T1?.state).toBe("done");

    // Corrupt the machine-state block.
    writeFileSync(path, readFileSync(path, "utf8").replace(/"done"/g, '"done'));
    expect(progress.load()).toBeNull(); // detected, not crashed

    // Resume: degrades to a clean re-run and completes.
    const report = await new Loop(passingProvider(["T1"]), new FakeVerifier(), {
      progress
    }).run(planTasks);
    expect(report.completed).toBe(true);
    expect(progress.load()?.tasks.T1?.state).toBe("done"); // rewritten valid
  });

  it("progress.md stays human-readable (table + log + json)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ns-human-"));
    const progress = new ProgressStore(join(dir, "progress.md"));
    await new Loop(passingProvider(["T1"]), new FakeVerifier(), {
      progress,
      runId: "run-x"
    }).run([mk({ id: "T1" })]);
    const text = readFileSync(join(dir, "progress.md"), "utf8");
    expect(text).toContain("| T1 | done | 1 |");
    expect(text).toContain("- T1 done");
    expect(text).toContain("```json");
  });
});

// ---------------------------------------------------------------------------
// ShellVerifier: real subprocess, real exit codes
// ---------------------------------------------------------------------------

describe("ShellVerifier", () => {
  it("reports pass/fail from real exit codes with captured output", async () => {
    const v = new ShellVerifier();
    const pass = await v.run("echo hello && exit 0", tmpdir());
    expect(pass.ok).toBe(true);
    expect(pass.output).toContain("hello");

    const fail = await v.run("echo nope >&2; exit 3", tmpdir());
    expect(fail.ok).toBe(false);
    expect(fail.exitCode).toBe(3);
    expect(fail.output).toContain("nope");
  });
});
