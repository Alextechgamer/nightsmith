import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BootstrapRuleViolation,
  CostMeter,
  FakePlannerBackend,
  Planner,
  analyzeRepo,
  approvePlan,
  enforceBootstrapRule,
  isApproved,
  loadApprovedPlan,
  loadPricing,
  writeDraftPlan
} from "../src/index.js";
import type { RepoAnalysis, TaskSpec } from "../src/index.js";

// ---------------------------------------------------------------------------
// helpers: synthetic repos
// ---------------------------------------------------------------------------

function nodeRepoWithTests(): string {
  const dir = mkdtempSync(join(tmpdir(), "ns-node-"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "sample-app",
      scripts: { test: "vitest run", lint: "eslint .", build: "tsc" },
      devDependencies: { typescript: "^5", vitest: "^2", react: "^18" }
    })
  );
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/index.ts"), "export const x = 1;\n");
  writeFileSync(join(dir, "README.md"), "# sample-app\n");
  return dir;
}

function pythonRepoNoTests(): string {
  const dir = mkdtempSync(join(tmpdir(), "ns-py-"));
  writeFileSync(join(dir, "requirements.txt"), "flask==3.0.0\n");
  writeFileSync(join(dir, "app.py"), "print('hello')\n");
  return dir;
}

const validPlanMd = (extra = ""): string =>
  [
    "# Plan",
    "",
    "```yaml",
    "- id: T1",
    "  outcome: smoke test exists and runs",
    "  type: bootstrap-check",
    "  depends_on: []",
    "  verify: 'python -m pytest'",
    "- id: T2",
    "  outcome: /health endpoint returns 200",
    "  type: new-behavior",
    "  depends_on: [T1]",
    "  verify: 'python -m pytest tests/test_health.py'",
    "```",
    extra
  ].join("\n");

const mkAnalysis = (over: Partial<RepoAnalysis> = {}): RepoAnalysis => ({
  stacks: ["python"],
  manifests: {},
  tree: [],
  testCommands: [],
  hasTestInfra: false,
  sampledFiles: {},
  ...over
});

// ---------------------------------------------------------------------------
// repo analysis
// ---------------------------------------------------------------------------

describe("analyzeRepo", () => {
  it("reads actual manifests and detects the node/ts stack + test infra", () => {
    const a = analyzeRepo(nodeRepoWithTests());
    expect(a.stacks).toContain("node");
    expect(a.stacks).toContain("typescript");
    expect(a.stacks).toContain("react");
    expect(a.hasTestInfra).toBe(true);
    expect(a.testCommands).toContain("npm test");
    expect(a.testCommands).toContain("npm run lint");
    expect(a.tree).toContain("src/index.ts");
    expect(a.manifests["package.json"]).toContain("sample-app");
    expect(a.sampledFiles["README.md"]).toContain("# sample-app");
  });

  it("detects a python repo with NO test infra (bootstrap path)", () => {
    const a = analyzeRepo(pythonRepoNoTests());
    expect(a.stacks).toContain("python");
    expect(a.stacks).toContain("flask");
    expect(a.hasTestInfra).toBe(false);
  });

  it('a "test" script that is the npm placeholder does not count as infra', () => {
    const dir = mkdtempSync(join(tmpdir(), "ns-placeholder-"));
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "x",
        scripts: { test: 'echo "Error: no test specified" && exit 1' }
      })
    );
    const a = analyzeRepo(dir);
    expect(a.hasTestInfra).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// planner
// ---------------------------------------------------------------------------

describe("Planner", () => {
  it("produces a linted, typed plan on the first good response", async () => {
    const backend = new FakePlannerBackend([validPlanMd()]);
    const planner = new Planner(backend);
    const result = await planner.plan(mkAnalysis(), "add a health endpoint");

    expect(result.halted).toBe(false);
    expect(result.iterations).toBe(1);
    expect(result.tasks).toHaveLength(2);
    expect(result.tasks[0]?.type).toBe("bootstrap-check");
    expect(backend.prompts[0]).toContain("add a health endpoint");
    expect(backend.prompts[0]).toContain("NONE DETECTED");
  });

  it("feeds lint errors back and self-corrects within the iteration cap", async () => {
    const badPlan = [
      "```yaml",
      "- id: T1",
      "  outcome: something",
      "  type: not-a-type",
      "  verify: 'true'",
      "```"
    ].join("\n");
    const backend = new FakePlannerBackend([badPlan, validPlanMd()]);
    const planner = new Planner(backend);
    const result = await planner.plan(mkAnalysis(), "goal");

    expect(result.halted).toBe(false);
    expect(result.iterations).toBe(2);
    expect(backend.prompts[1]).toContain("rejected by the linter");
    expect(backend.prompts[1]).toContain("invalid or missing type");
  });

  it("halts (not thrashes) when no lintable plan emerges within the cap", async () => {
    const backend = new FakePlannerBackend(["no yaml here at all"]);
    const planner = new Planner(backend, { maxIterations: 3 });
    const result = await planner.plan(mkAnalysis(), "goal");

    expect(result.halted).toBe(true);
    expect(result.iterations).toBe(3);
    expect(result.haltReason).toContain("exhausted 3 iterations");
    expect(result.tasks).toHaveLength(0);
  });

  it("planner sessions are metered under category planner", async () => {
    const backend = new FakePlannerBackend([validPlanMd()]);
    const meter = new CostMeter();
    const planner = new Planner(backend, {
      costMeter: meter,
      pricing: loadPricing(),
      model: "claude-fable-5"
    });
    await planner.plan(mkAnalysis(), "goal");

    expect(meter.allRows).toHaveLength(1);
    expect(meter.allRows[0]?.category).toBe("planner");
    // 5000 in * $3/M + 1500 out * $15/M
    expect(meter.totalUSD("planner")).toBeCloseTo(0.015 + 0.0225);
    expect(meter.totalUSD("task")).toBe(0);
  });

  it("a deliberately low PLANNER cap halts planning cleanly", async () => {
    const backend = new FakePlannerBackend([validPlanMd()]);
    const meter = new CostMeter({ caps: { runUSD: 100, plannerUSD: 0.001 } });
    const planner = new Planner(backend, {
      costMeter: meter,
      pricing: loadPricing(),
      model: "claude-fable-5"
    });
    const result = await planner.plan(mkAnalysis(), "goal");

    expect(result.halted).toBe(true);
    expect(result.haltReason).toContain("planner cost cap");
    expect(result.tasks).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// bootstrap rule
// ---------------------------------------------------------------------------

describe("enforceBootstrapRule", () => {
  const t = (over: Partial<TaskSpec> & { id: string }): TaskSpec => ({
    outcome: "x",
    type: "new-behavior",
    dependsOn: [],
    verify: "true",
    ...over
  });

  it("requires a bootstrap-check task when the repo has no test infra", () => {
    expect(() =>
      enforceBootstrapRule([t({ id: "T1" })], mkAnalysis({ hasTestInfra: false }))
    ).toThrow(BootstrapRuleViolation);
  });

  it("requires every feature task to depend on bootstrap (transitively ok)", () => {
    const tasks = [
      t({ id: "T1", type: "bootstrap-check" }),
      t({ id: "T2", dependsOn: ["T1"] }),
      t({ id: "T3", dependsOn: ["T2"] }), // transitive — fine
      t({ id: "T4" }) // orphan — violation
    ];
    expect(() =>
      enforceBootstrapRule(tasks, mkAnalysis({ hasTestInfra: false }))
    ).toThrow(/T4/);

    expect(() =>
      enforceBootstrapRule(tasks.slice(0, 3), mkAnalysis({ hasTestInfra: false }))
    ).not.toThrow();
  });

  it("does not apply when test infra already exists", () => {
    expect(() =>
      enforceBootstrapRule([t({ id: "T1" })], mkAnalysis({ hasTestInfra: true }))
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// approval checkpoint
// ---------------------------------------------------------------------------

describe("plan approval checkpoint", () => {
  it("draft plans are not approved; approval is explicit and durable", () => {
    const dir = mkdtempSync(join(tmpdir(), "ns-approve-"));
    const path = join(dir, "plan.md");

    writeDraftPlan(path, validPlanMd());
    expect(isApproved(path)).toBe(false);
    expect(() => loadApprovedPlan(path)).toThrow(/not approved/);

    approvePlan(path);
    expect(isApproved(path)).toBe(true);
    const tasks = loadApprovedPlan(path);
    expect(tasks).toHaveLength(2);

    // Idempotent: approving twice does not double the marker.
    approvePlan(path);
    const tasks2 = loadApprovedPlan(path);
    expect(tasks2).toHaveLength(2);
  });

  it("loading a missing plan fails loudly", () => {
    expect(() => loadApprovedPlan("/nonexistent/plan.md")).toThrow(/not found/);
  });
});
