/**
 * Wave 2 exit check: real 1-task run on a sandbox repo via ClaudeCliProvider.
 *
 * - Builds a tiny sandbox repo with a failing test (red).
 * - Runs one new-behavior task through the real `claude` CLI.
 * - Verifies via a separate ShellVerifier session.
 * - Compares ledger tokens against the CLI's own reported usage and prints
 *   both, plus the cost line.
 *
 * Run: node scripts/wave2-exit.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";
import {
  ClaudeCliProvider,
  CostMeter,
  Loop,
  ShellVerifier,
  loadPricing,
  renderStatus,
  parseUsage,
  parseReportedCost
} from "../dist/index.js";

// --- 1. sandbox repo -------------------------------------------------------
const repo = mkdtempSync(join(tmpdir(), "ns-sandbox-"));
execSync("git init -b main", { cwd: repo });

writeFileSync(
  join(repo, "slugify.mjs"),
  [
    "// slugify: lowercases and replaces spaces with dashes.",
    "// KNOWN GAP: does not strip punctuation yet.",
    "export function slugify(s) {",
    "  return s.toLowerCase().replace(/\\s+/g, '-');",
    "}",
    ""
  ].join("\n")
);
writeFileSync(
  join(repo, "test.mjs"),
  [
    "import { slugify } from './slugify.mjs';",
    "import assert from 'node:assert';",
    "assert.strictEqual(slugify('Hello World'), 'hello-world');",
    "assert.strictEqual(slugify(\"Rock & Roll, Baby!\"), 'rock-roll-baby');",
    "console.log('all tests pass');",
    ""
  ].join("\n")
);
execSync("git add -A && git commit -q -m 'sandbox: slugify with failing punctuation test'", {
  cwd: repo
});
console.log(`sandbox repo: ${repo}`);

// --- 2. one-task plan ------------------------------------------------------
const plan = [
  {
    id: "T1",
    outcome: "slugify strips punctuation so the punctuation test passes",
    type: "new-behavior",
    dependsOn: [],
    verify: "node test.mjs"
  }
];

// --- 3. run through the real CLI ------------------------------------------
const stateDir = mkdtempSync(join(tmpdir(), "ns-state-"));
const transcriptDir = join(stateDir, "transcripts");
mkdirSync(transcriptDir, { recursive: true });

const provider = new ClaudeCliProvider({
  transcriptDir,
  timeoutMs: 10 * 60 * 1000
});

const pre = await provider.preflight();
console.log(`preflight: ${pre.details}`);
if (!pre.ok) process.exit(1);

const meter = new CostMeter({
  ledgerPath: join(stateDir, "ledger.jsonl"),
  caps: { runUSD: 5 } // fail-closed: a cap is configured
});

const loop = new Loop(provider, new ShellVerifier(), {
  repoPath: repo,
  costMeter: meter,
  pricing: loadPricing(),
  model: "claude-fable-5",
  maxAttemptsPerTask: 2
});

const report = await loop.run(plan);

// --- 4. compare ledger vs the CLI's own numbers ---------------------------
console.log("\n--- run report ---");
console.log(JSON.stringify(report.tasks, null, 2));
console.log(`halt: ${report.halt}`);

console.log("\n--- ledger vs CLI-reported usage ---");
let allMatch = true;
for (const row of report.ledger) {
  if (!row.transcriptRef) {
    console.log(`${row.taskId} attempt ${row.attempt}: no transcriptRef — SKIP`);
    allMatch = false;
    continue;
  }
  const transcript = readFileSync(row.transcriptRef, "utf8");
  let parsed = null;
  try {
    parsed = JSON.parse(transcript);
  } catch {
    const i = transcript.lastIndexOf("{");
    if (i >= 0) { try { parsed = JSON.parse(transcript.slice(i)); } catch { /* ignore */ } }
  }
  const cliUsage = parseUsage(parsed, transcript);
  const match =
    row.usage.inputTokens === cliUsage.inputTokens &&
    row.usage.outputTokens === cliUsage.outputTokens &&
    row.usage.estimated === cliUsage.estimated;
  allMatch = allMatch && match;
  console.log(
    `${row.taskId} attempt ${row.attempt}: ledger ${row.usage.inputTokens}in/${row.usage.outputTokens}out/${row.usage.cacheTokens ?? 0}cache ` +
      `(estimated=${row.usage.estimated}) vs CLI ${cliUsage.inputTokens}in/${cliUsage.outputTokens}out — ${match ? "MATCH" : "MISMATCH"}`
  );
  const reported = parseReportedCost(parsed);
  if (reported !== undefined) {
    const costMatch = Math.abs((row.costUSD ?? 0) - reported) < 1e-9;
    allMatch = allMatch && costMatch;
    console.log(
      `  CLI total_cost_usd: $${reported.toFixed(4)} | ledger costUSD: $${(row.costUSD ?? 0).toFixed(4)} — ${costMatch ? "MATCH" : "MISMATCH"}`
    );
  }
}

console.log("\n--- status ---");
console.log(renderStatus(meter, "subscription"));

console.log("\n--- verify (fresh session, outside the loop) ---");
const final = await new ShellVerifier().run("node test.mjs", repo);
console.log(`verify: exit ${final.exitCode} — ${final.output.trim()}`);

// --- 5. deliberately low caps halt cleanly (run cap + planner cap) --------
console.log("\n--- low-cap halts (fail-closed) ---");

// Run cap: $0.000001 — the very first recorded row must breach it.
const tinyMeter = new CostMeter({ caps: { runUSD: 0.000001 } });
const capLoop = new Loop(provider, new ShellVerifier(), {
  repoPath: repo,
  costMeter: tinyMeter,
  pricing: loadPricing(),
  model: "claude-fable-5",
  maxAttemptsPerTask: 1
});
const capReport = await capLoop.run([
  {
    id: "C1",
    outcome: "trivial change that will never matter",
    type: "bootstrap-check",
    dependsOn: [],
    verify: "true"
  }
]);
const runCapOk = capReport.halt === "cost-cap" && !capReport.completed;
console.log(`run-cap halt: ${capReport.halt} — ${runCapOk ? "PASS" : "FAIL"}`);

// Planner cap: planner-category rows enforce their own smaller cap.
const plannerMeter = new CostMeter({ caps: { runUSD: 100, plannerUSD: 0.000001 } });
let plannerHalted = false;
try {
  plannerMeter.record({
    taskId: "PLAN",
    attempt: 1,
    providerId: "claude-cli",
    category: "planner",
    usage: { inputTokens: 10, outputTokens: 10, estimated: false },
    exitStatus: "success",
    timestamp: new Date().toISOString(),
    costUSD: 0.01
  });
} catch (err) {
  plannerHalted = err.name === "CostCapExceeded" && err.scope === "planner";
}
console.log(`planner-cap halt: ${plannerHalted ? "PASS" : "FAIL"}`);

const ok = report.completed && allMatch && final.ok && runCapOk && plannerHalted;
console.log(`\nWAVE 2 EXIT: ${ok ? "PASS" : "FAIL"}`);
process.exit(ok ? 0 : 1);
