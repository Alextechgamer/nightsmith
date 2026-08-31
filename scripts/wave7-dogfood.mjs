/**
 * Wave 7 dogfood: nightsmith builds a nightsmith feature, end to end.
 *
 * Full pipeline on THIS repo: analyzeRepo → real planner (metered, packs) →
 * lint → autonomous run (real Claude executor sessions, verify-gated,
 * commit-per-task, capped) → PR opened via gh. Human merges by hand.
 *
 * Feature: the webhook notification stub (v0.1 feature list) — fires JSON
 * events at a configured URL so later notifiers (Telegram etc.) are
 * adapters, not rewrites.
 *
 * Run: node scripts/wave7-dogfood.mjs
 */
import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import {
  ClaudeCliPlannerBackend,
  ClaudeCliProvider,
  CostMeter,
  Planner,
  ShellVerifier,
  analyzeRepo,
  loadPricing,
  loadSkillPacks,
  renderStatus,
  runAutonomous,
  buildRunReport
} from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const runId = `dogfood-${Date.now().toString(36)}`;
const stateDir = join(tmpdir(), `nightsmith-${runId}`);
mkdirSync(stateDir, { recursive: true });

const sh = (cmd) => execSync(cmd, { cwd: repo, stdio: "pipe" }).toString().trim();

// Preconditions: clean tree, on main.
if (sh("git status --porcelain") !== "") {
  console.error("working tree not clean — aborting");
  process.exit(1);
}
if (sh("git rev-parse --abbrev-ref HEAD") !== "main") {
  console.error("not on main — aborting");
  process.exit(1);
}

const packs = loadSkillPacks([join(repo, "skills")]);
const pricing = loadPricing();
const meter = new CostMeter({
  ledgerPath: join(stateDir, "ledger.jsonl"),
  caps: { runUSD: 15, plannerUSD: 4 } // fail-closed caps ON
});

// --- 1. plan (real planner, metered, planner pack injected) ---------------
console.log(`[${runId}] analyzing repo...`);
const analysis = analyzeRepo(repo);
console.log(`stacks: ${analysis.stacks.join(", ")} | testInfra: ${analysis.hasTestInfra}`);

const goal = [
  "Implement nightsmith's webhook notification stub (a committed v0.1 feature):",
  "- New module src/core/notify.ts: a WebhookNotifier class. Constructor takes",
  "  { url: string, timeoutMs?: number }. One method: notify(event) where event is",
  "  { type: 'run-started'|'task-done'|'task-failed'|'run-completed'|'run-halted',",
  "    runId: string, timestamp: string, payload?: Record<string, unknown> }.",
  "  It POSTs the event as JSON (content-type application/json) using global fetch,",
  "  resolves { ok: boolean, status?: number }, NEVER throws (network errors return",
  "  ok:false), and enforces the timeout via AbortController. Zero new dependencies.",
  "- Export WebhookNotifier and the NotifyEvent type from src/index.ts.",
  "- Tests in tests/notify.spec.ts using a real node:http server on an ephemeral",
  "  port: delivery success, non-2xx status, unreachable server (ok:false, no",
  "  throw), and timeout abort. Run with the existing vitest setup.",
  "- Keep eslint + tsc strict mode green (exactOptionalPropertyTypes is on).",
  "Design verifies so new-behavior checks are RED today, e.g. target",
  "tests/notify.spec.ts with 'npx vitest run tests/notify.spec.ts' and use a",
  "final preserve-behavior or gate task for the full suite."
].join("\n");

const planner = new Planner(new ClaudeCliPlannerBackend({ cwd: repo }), {
  costMeter: meter,
  pricing,
  model: "claude-fable-5",
  skillPacks: packs,
  maxIterations: 3
});

console.log("planning...");
const planResult = await planner.plan(analysis, goal);
if (planResult.halted) {
  console.error(`planner halted: ${planResult.haltReason}`);
  process.exit(1);
}
writeFileSync(join(stateDir, "generated-plan.md"), planResult.planMarkdown);
console.log(`plan (${planResult.tasks.length} tasks, ${planResult.iterations} iteration(s)):`);
for (const t of planResult.tasks) {
  console.log(`  ${t.id} [${t.type}] ${t.outcome}`);
  console.log(`      verify: ${t.verify}`);
  if (t.dependsOn.length) console.log(`      after: ${t.dependsOn.join(", ")}`);
}
console.log(`planning cost so far: $${meter.totalUSD("planner").toFixed(4)}`);

// --- 2. autonomous run ----------------------------------------------------
// bypassPermissions: executor sessions must run npm/vitest to iterate; the
// guards are the caps, the dedicated branch, verify gating, and PR-only
// output (see THREAT-MODEL.md T7).
const provider = new ClaudeCliProvider({
  skillPacks: packs,
  permissionMode: "bypassPermissions",
  transcriptDir: join(stateDir, "transcripts"),
  timeoutMs: 20 * 60 * 1000
});

console.log("\nstarting autonomous run...");
const { report, prUrl, branch } = await runAutonomous(
  {
    repoPath: repo,
    runId,
    provider,
    verifier: new ShellVerifier(10 * 60 * 1000),
    meter,
    pricing,
    model: "claude-fable-5",
    baseBranch: "main",
    prTitle: "nightsmith dogfood: webhook notification stub (built by nightsmith)",
    loop: { maxAttemptsPerTask: 3, maxConsecutiveFailures: 2, maxIterations: 15 }
  },
  planResult.tasks
);

const reportMd = buildRunReport(runId, report, meter, "subscription");
writeFileSync(join(stateDir, "run-report.md"), reportMd);
console.log("\n" + reportMd);
console.log(renderStatus(meter, "subscription"));
console.log(`\nbranch: ${branch}`);
console.log(`PR: ${prUrl ?? "none opened"}`);
console.log(`state dir: ${stateDir}`);
console.log(`\nWAVE 7 DOGFOOD: ${report.completed && prUrl ? "PASS" : "INCOMPLETE"}`);
process.exit(report.completed && prUrl ? 0 : 1);
