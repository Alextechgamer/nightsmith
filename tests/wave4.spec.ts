import { describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CostMeter,
  FakeProvider,
  FakeVerifier,
  GitDiffInspector,
  assertNotProtected,
  buildPrBody,
  buildRunReport,
  commitAll,
  currentBranch,
  ensureWorkBranch,
  loadPricing,
  runAutonomous
} from "../src/index.js";
import type { LedgerRow, ProviderAdapter, TaskSpec, VerifyResult } from "../src/index.js";

const mk = (over: Partial<TaskSpec> & { id: string }): TaskSpec => ({
  outcome: `outcome for ${over.id}`,
  type: "bootstrap-check",
  dependsOn: [],
  verify: `check-${over.id}`,
  ...over
});

const okVerify: VerifyResult = {
  ok: true,
  exitCode: 0,
  output: "all tests pass\n42 assertions",
  durationMs: 100
};

const row = (over: Partial<LedgerRow> = {}): LedgerRow => ({
  taskId: "T1",
  attempt: 1,
  providerId: "fake",
  usage: { inputTokens: 1000, outputTokens: 500, estimated: false },
  exitStatus: "success",
  timestamp: new Date().toISOString(),
  ...over
});

function gitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ns-git-"));
  execSync("git init -q -b main && git config user.email t@t && git config user.name t", {
    cwd: dir
  });
  writeFileSync(join(dir, "a.txt"), "one\n");
  execSync("git add -A && git commit -q -m init", { cwd: dir });
  return dir;
}

// ---------------------------------------------------------------------------
// git ops
// ---------------------------------------------------------------------------

describe("gitops", () => {
  it("creates and reuses a work branch; protects main", async () => {
    const repo = gitRepo();
    expect(await currentBranch(repo)).toBe("main");
    await expect(assertNotProtected(repo)).rejects.toThrow(/protected branch/);

    await ensureWorkBranch(repo, "nightsmith/run-1");
    expect(await currentBranch(repo)).toBe("nightsmith/run-1");
    await expect(assertNotProtected(repo)).resolves.toBeUndefined();

    // Reuse: calling again on an existing branch just checks it out.
    execSync("git checkout -q main", { cwd: repo });
    await ensureWorkBranch(repo, "nightsmith/run-1");
    expect(await currentBranch(repo)).toBe("nightsmith/run-1");
  });

  it("commitAll commits everything or reports nothing-to-commit", async () => {
    const repo = gitRepo();
    await ensureWorkBranch(repo, "nightsmith/run-2");
    expect(await commitAll(repo, "no changes")).toBe(false);

    writeFileSync(join(repo, "b.txt"), "two\n");
    expect(await commitAll(repo, "T1: add b")).toBe(true);
    const log = execSync("git log --oneline -1", { cwd: repo }).toString();
    expect(log).toContain("T1: add b");
  });

  it("GitDiffInspector reports uncommitted paths incl. renames", async () => {
    const repo = gitRepo();
    writeFileSync(join(repo, "c.txt"), "three\n");
    execSync("git mv a.txt moved.txt", { cwd: repo });
    const paths = await new GitDiffInspector().changedPaths(repo);
    expect(paths).toContain("c.txt");
    expect(paths).toContain("moved.txt");
  });
});

// ---------------------------------------------------------------------------
// PR body + run report
// ---------------------------------------------------------------------------

describe("PR body", () => {
  it("carries task evidence, verify output, and the honest cost line", () => {
    const meter = new CostMeter();
    meter.record(row({ costUSD: 1.25 }));
    meter.record(row({ category: "planner", attempt: 2, costUSD: 0.25 }));

    const body = buildPrBody({
      runId: "run-x",
      evidence: [
        { task: mk({ id: "T1", verify: "npm test" }), verify: okVerify, attempts: 2 }
      ],
      meter,
      pricingKind: "subscription",
      diffStat: "2 files changed, 40 insertions(+)"
    });

    expect(body).toContain("nightsmith never merges");
    expect(body).toContain("## T1");
    expect(body).toContain("attempts: 2");
    expect(body).toContain("verify command: `npm test`");
    expect(body).toContain("verify exit code: 0 (PASS)");
    expect(body).toContain("all tests pass");
    expect(body).toContain("$1.5000 API-equivalent value");
    expect(body).toContain('never "$0"');
    expect(body).toContain("of which planning: $0.2500");
    expect(body).toContain("2 files changed");
  });

  it("truncates giant verify output instead of flooding the PR", () => {
    const meter = new CostMeter();
    const body = buildPrBody({
      runId: "r",
      evidence: [
        {
          task: mk({ id: "T1" }),
          verify: { ...okVerify, output: "x".repeat(10_000) },
          attempts: 1
        }
      ],
      meter,
      pricingKind: "api"
    });
    expect(body).toContain("[truncated");
    expect(body.length).toBeLessThan(9_000);
  });

  it("estimated usage is disclosed in the cost section", () => {
    const meter = new CostMeter();
    meter.record(
      row({ usage: { inputTokens: 10, outputTokens: 5, estimated: true } })
    );
    const body = buildPrBody({
      runId: "r",
      evidence: [{ task: mk({ id: "T1" }), verify: okVerify, attempts: 1 }],
      meter,
      pricingKind: "api"
    });
    expect(body).toContain("tokenizer estimates");
  });
});

describe("run report", () => {
  it("renders task table, ledger table, and cost lines", () => {
    const meter = new CostMeter();
    meter.record(row({ costUSD: 0.5 }));
    const md = buildRunReport(
      "run-y",
      {
        tasks: [
          { id: "T1", state: "done", attempts: 1 },
          { id: "T2", state: "failed", attempts: 3, reason: "verify failed (exit 1)" }
        ],
        ledger: [row({ costUSD: 0.5 })],
        completed: false,
        halt: "breaker"
      },
      meter,
      "api"
    );
    expect(md).toContain("halt: breaker");
    expect(md).toContain("| T1 | done | 1 |");
    expect(md).toContain("| T2 | failed | 3 | verify failed (exit 1) |");
    expect(md).toContain("states: done=1, failed=1");
    expect(md).toContain("| T1 | 1 | success | 1000 | 500 |");
  });
});

// ---------------------------------------------------------------------------
// autonomous mode safety
// ---------------------------------------------------------------------------

describe("autonomous mode safety (§2.5)", () => {
  it("fail-closed: refuses to start without a configured cap", async () => {
    const repo = gitRepo();
    await expect(
      runAutonomous(
        {
          repoPath: repo,
          runId: "r1",
          provider: new FakeProvider({ tasks: {} }),
          verifier: new FakeVerifier(),
          meter: new CostMeter(), // no caps!
          pricing: loadPricing(),
          skipOwnershipCheck: true
        },
        [mk({ id: "T1" })]
      )
    ).rejects.toThrow(/refuses to start: no spend/);
  });

  it("runs on a dedicated branch and commits per task (no PR without remote)", async () => {
    const repo = gitRepo();
    // Provider "does work": write the change during the task session (a
    // pre-existing edit would now be refused as a dirty tree — R011).
    const fake = new FakeProvider({
      tasks: { T1: { failuresBeforeSuccess: 0, transcript: "ok" } }
    });
    const provider: ProviderAdapter = {
      id: fake.id,
      displayName: fake.displayName,
      authMode: fake.authMode,
      preflight: () => fake.preflight(),
      pricing: () => fake.pricing(),
      runTask: (spec, ctx) => {
        writeFileSync(join(ctx.repoPath, "work.txt"), "done by executor\n");
        return fake.runTask(spec, ctx);
      }
    };

    // No origin remote: expect push to fail AFTER the loop — so use a plan
    // whose single task succeeds, and catch the push error.
    let err: Error | null = null;
    try {
      await runAutonomous(
        {
          repoPath: repo,
          runId: "r2",
          provider,
          verifier: new FakeVerifier(),
          meter: new CostMeter({ caps: { runUSD: 10 } }),
          pricing: loadPricing(),
          skipOwnershipCheck: true
        },
        [mk({ id: "T1" })]
      );
    } catch (e) {
      err = e as Error;
    }
    // The push fails (no origin) — but the branch and the commit exist.
    expect(err).not.toBeNull();
    expect(await currentBranch(repo)).toBe("nightsmith/r2");
    const log = execSync("git log --oneline", { cwd: repo }).toString();
    expect(log).toContain("T1: outcome for T1");
  });
});
