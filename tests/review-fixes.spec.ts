import { describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CostMeter,
  FakePlannerBackend,
  FakeProvider,
  FakeVerifier,
  Loop,
  Planner,
  ProgressStore,
  loadPricing,
  runAutonomous
} from "../src/index.js";
import type {
  LedgerRow,
  OpenPrOptions,
  RepoAnalysis,
  ProviderAdapter,
  RunCtx,
  TaskRunResult,
  TaskSpec
} from "../src/index.js";

/**
 * Regression tests for the 2026-12-12 code review findings. Everything runs
 * against temp dirs, disposable local git repos (a local bare repo stands in
 * for origin) and stub providers — no model calls, no network, no gh.
 */

const mk = (over: Partial<TaskSpec> & { id: string }): TaskSpec => ({
  outcome: `outcome for ${over.id}`,
  type: "bootstrap-check",
  dependsOn: [],
  verify: `check-${over.id}`,
  ...over
});

const sh = (cmd: string, cwd: string): string => execSync(cmd, { cwd }).toString();

/** A disposable repo on main with a local bare repo as its origin. */
function repoWithLocalOrigin(): { repo: string; origin: string } {
  const root = mkdtempSync(join(tmpdir(), "ns-review-"));
  const origin = join(root, "origin.git");
  const repo = join(root, "work");
  sh(`git init -q --bare ${origin}`, root);
  sh(`git init -q -b main ${repo}`, root);
  sh("git config user.email t@t && git config user.name t", repo);
  writeFileSync(join(repo, "a.txt"), "one\n");
  sh(`git add -A && git commit -q -m init && git remote add origin ${origin}`, repo);
  sh("git push -q origin main", repo);
  return { repo, origin };
}

/**
 * Stub executor: each scripted task writes its files into the repo and
 * reports success. Unscripted tasks error. Counts every session it serves.
 */
class EditingProvider implements ProviderAdapter {
  readonly id = "stub-editor";
  readonly displayName = "Stub editing provider (test double)";
  readonly authMode = "api-key" as const;
  calls = 0;

  constructor(private edits: Record<string, Record<string, string>>) {}

  preflight(): Promise<{ ok: boolean; details: string }> {
    return Promise.resolve({ ok: true, details: "stub" });
  }

  runTask(spec: TaskSpec, ctx: RunCtx): Promise<TaskRunResult> {
    this.calls++;
    const files = this.edits[spec.id];
    if (files) {
      for (const [path, body] of Object.entries(files)) {
        writeFileSync(join(ctx.repoPath, path), body);
      }
    }
    return Promise.resolve({
      transcriptRef: `stub:${spec.id}:${ctx.attempt}`,
      usage: { inputTokens: 1000, outputTokens: 500, estimated: false },
      exitStatus: files ? "success" : "error",
      artifacts: []
    });
  }

  pricing(): { kind: "api"; perMTok: Record<string, number> } {
    return { kind: "api", perMTok: { input: 3, output: 15 } };
  }
}

function prStub(): { opened: OpenPrOptions[]; open: (o: OpenPrOptions) => Promise<string> } {
  const opened: OpenPrOptions[] = [];
  return {
    opened,
    open: (o) => {
      opened.push(o);
      return Promise.resolve("https://example.invalid/pr/1");
    }
  };
}

// ---------------------------------------------------------------------------
// R011: a run publishes only verified task output
// ---------------------------------------------------------------------------

describe("R011: autonomous runs publish only verified changes", () => {
  it("refuses a dirty working tree before any session or branch change", async () => {
    const { repo } = repoWithLocalOrigin();
    writeFileSync(join(repo, "a.txt"), "local, uncommitted edit\n");
    writeFileSync(join(repo, "scratch.txt"), "untracked\n");
    const provider = new EditingProvider({ T1: { "b.txt": "b\n" } });
    const pr = prStub();

    await expect(
      runAutonomous(
        {
          repoPath: repo,
          runId: "dirty",
          provider,
          verifier: new FakeVerifier(),
          meter: new CostMeter({ caps: { runUSD: 10 } }),
          pricing: loadPricing(),
          skipOwnershipCheck: true,
          openPr: pr.open
        },
        [mk({ id: "T1" })]
      )
    ).rejects.toThrow(/dirty working tree/);
    expect(provider.calls).toBe(0);
    expect(pr.opened).toHaveLength(0);
    expect(sh("git rev-parse --abbrev-ref HEAD", repo).trim()).toBe("main");
    // The user's edits are untouched.
    expect(sh("git status --porcelain", repo)).toContain("a.txt");
  });

  it("a failed task's edits never reach the pushed branch; a passing task's do", async () => {
    const { repo, origin } = repoWithLocalOrigin();
    const provider = new EditingProvider({
      T1: { "failed.txt": "never verified\n", "a.txt": "clobbered by T1\n" },
      T2: { "passed.txt": "verified\n" }
    });
    const verifier = new FakeVerifier();
    verifier.script("check-T1", [false]); // T1 never verifies
    const pr = prStub();

    const { report, prUrl } = await runAutonomous(
      {
        repoPath: repo,
        runId: "r011",
        provider,
        verifier,
        meter: new CostMeter({ caps: { runUSD: 10 } }),
        pricing: loadPricing(),
        skipOwnershipCheck: true,
        openPr: pr.open,
        loop: { maxAttemptsPerTask: 2, maxConsecutiveFailures: 5 }
      },
      [mk({ id: "T1" }), mk({ id: "T2" })]
    );

    expect(report.tasks).toMatchObject([
      { id: "T1", state: "failed" },
      { id: "T2", state: "done" }
    ]);
    expect(prUrl).toBe("https://example.invalid/pr/1");

    // Inspect what actually went out: the branch as the (local) origin has it.
    const outgoing = sh("git diff --name-only main nightsmith/r011", origin)
      .trim()
      .split("\n");
    expect(outgoing).toEqual(["passed.txt"]);
    const log = sh("git log --format=%s main..nightsmith/r011", origin);
    expect(log).toContain("T2: outcome for T2");
    expect(log).not.toContain("T1");
    // Rolled back locally too: nothing of T1 lingers in the tree.
    expect(sh("git status --porcelain", repo).trim()).toBe("");
    expect(pr.opened[0]?.body).toContain("## T2");
    expect(pr.opened[0]?.body).not.toContain("## T1");
  });

  it("a commit whose post-commit verify fails is rolled back, not published", async () => {
    const { repo, origin } = repoWithLocalOrigin();
    const provider = new EditingProvider({
      T1: { "regressed.txt": "passes once, then not\n" },
      T2: { "passed.txt": "verified\n" }
    });
    const verifier = new FakeVerifier();
    // Loop verify passes; the post-commit re-verify fails.
    verifier.script("check-T1", [true, false]);
    const pr = prStub();

    const { report } = await runAutonomous(
      {
        repoPath: repo,
        runId: "postcommit",
        provider,
        verifier,
        meter: new CostMeter({ caps: { runUSD: 10 } }),
        pricing: loadPricing(),
        skipOwnershipCheck: true,
        openPr: pr.open,
        loop: { maxConsecutiveFailures: 5 }
      },
      [mk({ id: "T1" }), mk({ id: "T2" })]
    );

    expect(report.tasks[0]).toMatchObject({ id: "T1", state: "failed" });
    expect(report.tasks[1]).toMatchObject({ id: "T2", state: "done" });
    const outgoing = sh("git diff --name-only main nightsmith/postcommit", origin).trim();
    expect(outgoing).toBe("passed.txt");
    expect(sh("git log --format=%s main..nightsmith/postcommit", origin)).not.toContain("T1");
  });

  it("refuses to publish when the run branch carries commits without evidence", async () => {
    const { repo, origin } = repoWithLocalOrigin();
    // A leftover commit on the run branch from outside this run.
    sh("git checkout -q -b nightsmith/stale", repo);
    writeFileSync(join(repo, "stale.txt"), "unverified\n");
    sh("git add -A && git commit -q -m 'stale work' && git checkout -q main", repo);
    const provider = new EditingProvider({ T1: { "passed.txt": "verified\n" } });
    const pr = prStub();

    await expect(
      runAutonomous(
        {
          repoPath: repo,
          runId: "stale",
          provider,
          verifier: new FakeVerifier(),
          meter: new CostMeter({ caps: { runUSD: 10 } }),
          pricing: loadPricing(),
          skipOwnershipCheck: true,
          openPr: pr.open
        },
        [mk({ id: "T1" })]
      )
    ).rejects.toThrow(/no verification evidence/);
    expect(pr.opened).toHaveLength(0);
    expect(sh("git branch --list nightsmith/stale", origin).trim()).toBe("");
  });
});

// ---------------------------------------------------------------------------
// R038: autonomous runs need a real run cap, checked before every session
// ---------------------------------------------------------------------------

const spentRow = (over: Partial<LedgerRow> = {}): LedgerRow => ({
  taskId: "T0",
  attempt: 1,
  providerId: "stub",
  usage: { inputTokens: 1, outputTokens: 1, estimated: false },
  exitStatus: "success",
  timestamp: new Date().toISOString(),
  ...over
});

const analysis: RepoAnalysis = {
  stacks: ["python"],
  manifests: {},
  tree: [],
  testCommands: [],
  hasTestInfra: false,
  sampledFiles: {}
};

const plannerMd = [
  "```yaml",
  "- id: T1",
  "  outcome: smoke test exists and runs",
  "  type: bootstrap-check",
  "  depends_on: []",
  "  verify: 'python -m pytest'",
  "```"
].join("\n");

describe("R038: budgets bound executor spend before any session starts", () => {
  const start = (meter: CostMeter, provider: EditingProvider): Promise<unknown> => {
    const { repo } = repoWithLocalOrigin();
    return runAutonomous(
      {
        repoPath: repo,
        runId: "budget",
        provider,
        verifier: new FakeVerifier(),
        meter,
        pricing: loadPricing(),
        skipOwnershipCheck: true,
        openPr: prStub().open
      },
      [mk({ id: "T1" })]
    );
  };

  it("a planner-only budget makes zero provider calls", async () => {
    const provider = new EditingProvider({ T1: { "b.txt": "b\n" } });
    await expect(start(new CostMeter({ caps: { plannerUSD: 4 } }), provider)).rejects.toThrow(
      /refuses to start: no spend.*run cap/
    );
    expect(provider.calls).toBe(0);
  });

  it("invalid caps are rejected outright (they could never trigger)", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0, -5]) {
      expect(() => new CostMeter({ caps: { runUSD: bad } })).toThrow(/invalid cost cap runUSD/);
      expect(() => new CostMeter({ caps: { runUSD: 10, plannerUSD: bad } })).toThrow(
        /invalid cost cap plannerUSD/
      );
    }
  });

  it("an already-exhausted ledger makes zero provider calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ns-spent-"));
    const ledgerPath = join(dir, "ledger.jsonl");
    writeFileSync(ledgerPath, JSON.stringify(spentRow({ costUSD: 5 })) + "\n");

    // Autonomous preflight refuses.
    const provider = new EditingProvider({ T1: { "b.txt": "b\n" } });
    await expect(
      start(new CostMeter({ ledgerPath, caps: { runUSD: 5 } }), provider)
    ).rejects.toThrow(/refuses to start: run cost cap exceeded/);
    expect(provider.calls).toBe(0);

    // The loop itself also checks before each session (no extra session bought).
    const fake = new FakeProvider({ tasks: { T1: { failuresBeforeSuccess: 0, transcript: "x" } } });
    const report = await new Loop(fake, new FakeVerifier(), {
      costMeter: new CostMeter({ ledgerPath, caps: { runUSD: 5 } }),
      pricing: loadPricing()
    }).run([mk({ id: "T1" })]);
    expect(report.halt).toBe("cost-cap");
    expect(report.ledger).toHaveLength(0);
    expect(fake.transcripts).toHaveLength(0);
    expect(report.tasks[0]?.state).toBe("pending");
  });

  it("the planner checks its allowance before a session; it does not cap executors", async () => {
    // Planner allowance already spent: zero planner sessions.
    const exhausted = new CostMeter({ caps: { runUSD: 100, plannerUSD: 1 } });
    exhausted.record(spentRow({ category: "task", costUSD: 0.5 }));
    expect(() => exhausted.record(spentRow({ category: "planner", costUSD: 1 }))).toThrow();
    const backend = new FakePlannerBackend([plannerMd]);
    const result = await new Planner(backend, {
      costMeter: exhausted,
      pricing: loadPricing()
    }).plan(analysis, "goal");
    expect(result.halted).toBe(true);
    expect(result.haltReason).toContain("planner cost cap");
    expect(backend.prompts).toHaveLength(0);

    // ...while executor sessions under the valid run cap still go ahead.
    const fake = new FakeProvider({ tasks: { T1: { failuresBeforeSuccess: 0, transcript: "ok" } } });
    const report = await new Loop(fake, new FakeVerifier(), {
      costMeter: exhausted,
      pricing: loadPricing(),
      model: "claude-fable-5"
    }).run([mk({ id: "T1" })]);
    expect(report.completed).toBe(true);
    expect(fake.transcripts).toHaveLength(1);
    expect(report.ledger[0]?.category).toBe("task");
  });
});

// ---------------------------------------------------------------------------
// R178: resuming a changed plan reruns changed tasks and their dependents
// ---------------------------------------------------------------------------

describe("R178: progress records are tied to the task definition", () => {
  const passing = (ids: string[]): FakeProvider =>
    new FakeProvider({
      tasks: Object.fromEntries(
        ids.map((id) => [id, { failuresBeforeSuccess: 0, transcript: `${id} ok` }])
      )
    });

  it("a changed verifier reruns that task and its dependents; unchanged work is kept", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ns-fp-"));
    const progress = new ProgressStore(join(dir, "progress.md"));
    const v1 = [
      mk({ id: "T1" }),
      mk({ id: "T2", dependsOn: ["T1"] }),
      mk({ id: "T3" })
    ];
    const r1 = await new Loop(passing(["T1", "T2", "T3"]), new FakeVerifier(), {
      progress
    }).run(v1);
    expect(r1.completed).toBe(true);
    expect(progress.load()?.tasks.T1?.fingerprint).toMatch(/^[0-9a-f]{64}$/);

    // Same IDs, but T1's check changed.
    const v2 = [
      mk({ id: "T1", verify: "check-T1 --stricter" }),
      mk({ id: "T2", dependsOn: ["T1"] }),
      mk({ id: "T3" })
    ];
    const provider = passing(["T1", "T2", "T3"]);
    const verifier = new FakeVerifier();
    const r2 = await new Loop(provider, verifier, { progress }).run(v2);

    expect(r2.completed).toBe(true);
    expect(provider.transcripts.map((t) => t.taskId)).toEqual(["T1", "T2"]); // T3 kept
    expect(verifier.calls.map((c) => c.command)).toContain("check-T1 --stricter");
    expect(verifier.calls.map((c) => c.command)).not.toContain("check-T3");
  });

  it("a corrected bounced task runs on resume", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ns-fp-bounce-"));
    const progress = new ProgressStore(join(dir, "progress.md"));
    // Run 1: the new-behavior check already passes before the work -> bounced.
    const v1 = new FakeVerifier();
    v1.script("weak-check", [true]);
    const r1 = await new Loop(passing(["T1"]), v1, { progress }).run([
      mk({ id: "T1", type: "new-behavior", verify: "weak-check" })
    ]);
    expect(r1.tasks[0]?.state).toBe("bounced");

    // Run 2: planner corrected the check (red before, green after).
    const v2 = new FakeVerifier();
    v2.script("real-check", [false, true]);
    const provider = passing(["T1"]);
    const r2 = await new Loop(provider, v2, { progress }).run([
      mk({ id: "T1", type: "new-behavior", verify: "real-check" })
    ]);
    expect(r2.tasks[0]?.state).toBe("done");
    expect(provider.transcripts).toHaveLength(1);
  });

  it("progress written without fingerprints is not trusted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ns-fp-legacy-"));
    const progress = new ProgressStore(join(dir, "progress.md"));
    progress.save({
      version: 1,
      runId: "legacy",
      tasks: { T1: { state: "done", attempts: 1 } },
      log: []
    });
    const provider = passing(["T1"]);
    const r = await new Loop(provider, new FakeVerifier(), { progress }).run([mk({ id: "T1" })]);
    expect(r.completed).toBe(true);
    expect(provider.transcripts).toHaveLength(1);
  });
});
