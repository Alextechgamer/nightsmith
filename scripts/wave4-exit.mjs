/**
 * Wave 4 exit check: REAL autonomous run on a sandbox GitHub repo.
 *
 * Exit criteria (plan.md §4 Wave 4):
 *  - autonomous run opens >= 1 PR whose body contains passing verification
 *    output and a cost line
 *  - the no-merge-codepath test exists and passes (covered by vitest)
 *
 * Creates a throwaway repo under the gh user, runs one task through the
 * real Claude CLI, and opens the PR. Prints the PR URL for inspection.
 *
 * Run: node scripts/wave4-exit.mjs [--keep]
 */
import { execSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ClaudeCliProvider,
  CostMeter,
  ShellVerifier,
  loadPricing,
  runAutonomous,
  buildRunReport
} from "../dist/index.js";

const keep = process.argv.includes("--keep");
const runId = `w4-${Date.now().toString(36)}`;
const repoName = `nightsmith-sandbox-${runId}`;

const sh = (cmd, cwd) => execSync(cmd, { cwd, stdio: "pipe" }).toString();

// --- 1. local sandbox repo -------------------------------------------------
const repo = mkdtempSync(join(tmpdir(), "ns-w4-"));
sh("git init -q -b main", repo);
writeFileSync(
  join(repo, "package.json"),
  JSON.stringify(
    {
      name: "sandbox-mathlib",
      type: "module",
      scripts: { test: "node --test" },
      private: true
    },
    null,
    2
  )
);
writeFileSync(
  join(repo, "math.mjs"),
  [
    "// Tiny math helpers.",
    "export function mean(xs) {",
    "  return xs.reduce((a, b) => a + b, 0) / xs.length;",
    "}",
    "// TODO: median(xs) is not implemented yet.",
    ""
  ].join("\n")
);
writeFileSync(
  join(repo, "tests/math.test.mjs").replace("/tests/", "/"),
  "" // placeholder; real test dir next
);
sh("mkdir -p tests", repo);
writeFileSync(
  join(repo, "tests", "math.test.mjs"),
  [
    "import { test } from 'node:test';",
    "import assert from 'node:assert';",
    "import { mean, median } from '../math.mjs';",
    "test('mean', () => assert.strictEqual(mean([1, 2, 3]), 2));",
    "test('median odd', () => assert.strictEqual(median([3, 1, 2]), 2));",
    "test('median even', () => assert.strictEqual(median([4, 1, 3, 2]), 2.5));",
    ""
  ].join("\n")
);
sh("rm -f math.test.mjs", repo);
sh("git add -A && git commit -q -m 'mathlib: mean + failing median tests'", repo);

// --- 2. throwaway GitHub repo ---------------------------------------------
console.log(`creating sandbox repo ${repoName}...`);
sh(`gh repo create ${repoName} --private --source=. --push`, repo);
console.log("pushed main.");

let exitCode = 1;
try {
  // --- 3. real autonomous run ---------------------------------------------
  const meter = new CostMeter({ caps: { runUSD: 5 } }); // fail-closed cap ON
  const provider = new ClaudeCliProvider({
    transcriptDir: join(repo, ".nightsmith-transcripts"),
    timeoutMs: 10 * 60 * 1000
  });

  const plan = [
    {
      id: "T1",
      outcome: "median(xs) implemented; the failing median tests pass",
      type: "new-behavior",
      dependsOn: [],
      verify: "npm test"
    }
  ];

  const { report, prUrl, branch } = await runAutonomous(
    {
      repoPath: repo,
      runId,
      provider,
      verifier: new ShellVerifier(5 * 60 * 1000),
      meter,
      pricing: loadPricing(),
      model: "claude-fable-5",
      prTitle: `nightsmith: implement median() [${runId}]`
    },
    plan
  );

  console.log("\n--- run report ---");
  console.log(buildRunReport(runId, report, meter, "subscription"));
  console.log(`branch: ${branch}`);
  console.log(`PR: ${prUrl ?? "none opened"}`);

  // --- 4. verify the PR from the OUTSIDE (gh api, not our own claim) ------
  if (!prUrl) throw new Error("no PR was opened");
  const prJson = JSON.parse(
    sh(`gh pr view ${prUrl} --json title,body,state,headRefName`, repo)
  );
  const body = prJson.body ?? "";
  const checks = [
    [prJson.state === "OPEN", `PR is OPEN (${prJson.state})`],
    [prJson.headRefName === branch, `PR head is the run branch (${prJson.headRefName})`],
    [body.includes("verify exit code: 0 (PASS)"), "body contains passing verify exit code"],
    [/tests? pass|# pass 3|pass 3/i.test(body), "body contains verification output"],
    [/\$\d+\.\d{4}/.test(body), "body contains a cost line"],
    [
      /\$\d*[1-9]\d*\.\d{4}|\$\d+\.\d*[1-9]/.test(body),
      "cost line is NONZERO (subscription honesty)"
    ],
    [body.includes("never merges"), "body states nightsmith never merges"],
    [report.completed, "run completed"]
  ];
  let failures = 0;
  console.log("\n--- external PR checks ---");
  for (const [ok, label] of checks) {
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}`);
    if (!ok) failures++;
  }

  console.log(`\nWAVE 4 EXIT: ${failures === 0 ? "PASS" : "FAIL"}`);
  console.log(`inspect: ${prUrl}`);
  exitCode = failures === 0 ? 0 : 1;
} finally {
  if (!keep) {
    console.log(`\ncleaning up ${repoName} (pass --keep to retain)...`);
    try {
      sh(`gh repo delete ${repoName} --yes`, repo);
      console.log("sandbox repo deleted.");
    } catch (err) {
      console.log(
        `could not delete sandbox repo (delete_repo scope missing?): ${err.message}\n` +
          `delete manually: gh repo delete ${repoName} --yes`
      );
    }
  }
}
process.exit(exitCode);
